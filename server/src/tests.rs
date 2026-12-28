use crate::{
    accounts,
    api::{router, App},
    auth,
    config::Config,
    downloads::Downloads,
    invites,
    lookup::Lookups,
    storage, worker,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use sqlx::PgPool;
use std::{future::Future, sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use tower::ServiceExt;
use uuid::Uuid;

/// Run a check on a new database, which is dropped even if the check fails.
pub(crate) async fn with_database<F>(check: impl FnOnce(PgPool) -> F)
where
    F: Future<Output = ()> + Send + 'static,
{
    let admin = PgPool::connect(&std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL"))
        .await
        .unwrap();
    let name = format!("test_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE DATABASE {name}"))
        .execute(&admin)
        .await
        .unwrap();
    let mut url = url::Url::parse(&std::env::var("TEST_DATABASE_URL").unwrap()).unwrap();
    url.set_path(&name);
    let pool = PgPool::connect(url.as_str()).await.unwrap();
    sqlx::migrate!().run(&pool).await.unwrap();
    let result = tokio::spawn(check(pool.clone())).await;
    pool.close().await;
    sqlx::query(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .execute(&admin)
        .await
        .unwrap();
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn database_api() {
    with_database(check_api).await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn storage_is_shared_fairly() {
    with_database(check_storage).await;
}

/// Create an account with one key.
pub(crate) async fn add_account(pool: &PgPool, name: &str, token: &str) -> Uuid {
    let mut connection = pool.acquire().await.unwrap();
    let account = accounts::create(&mut connection, name).await.unwrap();
    auth::issue(&mut connection, account, token).await.unwrap();
    account
}

async fn check_api(pool: PgPool) {
    let token = "a".repeat(64);
    let account = add_account(&pool, "test", &token).await;
    let config = Arc::new(Config {
        account_lookups_per_hour: 1,
        ..Config::default()
    });
    let lookups_dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let app = App {
        pool: pool.clone(),
        config: config.clone(),
        lookups: Lookups::new("true".into(), lookups_dir.clone(), config),
        downloads: Downloads::new(1),
        admissions: Arc::new(Semaphore::new(16)),
        requests: Arc::new(Semaphore::new(64)),
        submitted: Arc::default(),
    };
    let admissions = app.admissions.clone();
    let requests = app.requests.clone();
    let router = router(app);
    let body = r#"{
        "url": "https://youtu.be/abcdefghijk",
        "start_ms": 0,
        "end_ms": 1000,
        "mode": "video",
        "title": "Example"
    }"#;
    let submit = |auth: bool| {
        let mut r = Request::post("/api/jobs").header("content-type", "application/json");
        if auth {
            r = r.header("authorization", format!("Bearer {token}"));
        }
        r.body(Body::from(body)).unwrap()
    };
    let list = |token: &str, limit: i32| {
        Request::get(format!("/api/jobs?limit={limit}"))
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        router
            .clone()
            .oneshot(submit(false))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    // Advance lookups need a key, accept only YouTube videos and are limited.
    for (token, url, status) in [
        ("b".repeat(64), "https://youtu.be/abcdefghijk", 401),
        (token.clone(), "https://example.com/abcdefghijk", 400),
        (token.clone(), "https://youtu.be/abcdefghijk", 202),
        (
            token.clone(),
            "https://www.youtube.com/shorts/lmnopqrstuv",
            429,
        ),
    ] {
        let request = Request::post("/api/lookups")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(format!(r#"{{"url":"{url}"}}"#)))
            .unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status, "{url}");
    }
    let _ = tokio::fs::remove_dir_all(lookups_dir).await;
    // Invalid keys are rejected without waiting for the body.
    let mut stalled = submit(false);
    *stalled.body_mut() =
        Body::from_stream(futures_util::stream::pending::<Result<Vec<u8>, String>>());
    let response = tokio::time::timeout(Duration::from_secs(2), router.clone().oneshot(stalled))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let mut large = submit(true);
    *large.body_mut() = Body::from(format!("{body}{}", " ".repeat(16 * 1024)));
    let response = router.clone().oneshot(large).await.unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let slots = requests.acquire_many_owned(64).await.unwrap();
    let busy = router.clone().oneshot(submit(true)).await.unwrap();
    assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
    drop(slots);
    let slots = admissions.clone().acquire_many_owned(16).await.unwrap();
    let busy = router.clone().oneshot(submit(true)).await.unwrap();
    assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(busy.headers()["retry-after"], "1");
    drop(slots);

    // Unknown keys must not wait for the global admission lock.
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(789632)")
        .execute(&mut *lock)
        .await
        .unwrap();
    let invalid = Request::post("/api/jobs")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {}", "b".repeat(64)))
        .body(Body::from(body))
        .unwrap();
    let response = tokio::time::timeout(Duration::from_secs(2), router.clone().oneshot(invalid))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    lock.rollback().await.unwrap();

    // Submitting also removes outdated rows.
    for outdated in [
        "INSERT INTO submissions VALUES (gen_random_uuid(), $1, 9999999, now() - INTERVAL '25 hours')",
        "INSERT INTO jobs(id,account_id,url,start_ms,end_ms,mode,state,failed_at)
         VALUES (gen_random_uuid(), $1, '', 0, 1, 'video', 'failed', now() - INTERVAL '8 days')",
    ] {
        sqlx::query(outdated)
            .bind(account)
            .execute(&pool)
            .await
            .unwrap();
    }
    let response = router.clone().oneshot(submit(true)).await.unwrap();
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let rows: (i64, i64) =
        sqlx::query_as("SELECT (SELECT count(*) FROM submissions), (SELECT count(*) FROM jobs)")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(rows, (1, 1));
    let value: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    let id: Uuid = value["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(id.get_version_num(), 4);
    // Accounts list only their own jobs, newest first.
    let other = "c".repeat(64);
    let other_account = add_account(&pool, "other", &other).await;
    let [newer, foreign] = [(); 2].map(|_| Uuid::new_v4());
    for (job, owner) in [(newer, account), (foreign, other_account)] {
        sqlx::query(
            r#"
            INSERT INTO jobs(id,url,start_ms,end_ms,mode,state,account_id,created_at)
            VALUES ($1, 'https://youtu.be/abcdefghijk', 0, 1000, 'video', 'failed', $2,
                    now() + INTERVAL '1 minute')
            "#,
        )
        .bind(job)
        .bind(owner)
        .execute(&pool)
        .await
        .unwrap();
    }
    for (token, limit, expected) in [
        (&token, 5, vec![newer, id]),
        (&token, 1, vec![newer]),
        (&other, 5, vec![foreign]),
    ] {
        let response = router.clone().oneshot(list(token, limit)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 8192).await.unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let jobs = value["jobs"].as_array().unwrap();
        let ids: Vec<Uuid> = jobs
            .iter()
            .map(|job| job["id"].as_str().unwrap().parse().unwrap())
            .collect();
        assert_eq!(ids, expected);
        if let Some(job) = jobs.iter().find(|job| job["id"] == id.to_string()) {
            assert_eq!(job["title"], "Example");
            assert_eq!(job["url"], "https://www.youtube.com/watch?v=abcdefghijk");
            assert_eq!(job["end_ms"], 1000);
        }
    }
    sqlx::query("DELETE FROM jobs WHERE state = 'failed'")
        .execute(&pool)
        .await
        .unwrap();
    // Only the account that created a job can delete it.
    let doomed = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO jobs(id,url,start_ms,end_ms,mode,account_id) VALUES ($1,'',0,1,'video',$2)",
    )
    .bind(doomed)
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
    for (token, expected) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some(&other), StatusCode::NOT_FOUND),
        (Some(&token), StatusCode::OK),
        (Some(&token), StatusCode::NOT_FOUND),
    ] {
        let mut request = Request::delete(format!("/api/jobs/{doomed}"));
        if let Some(token) = token {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let request = request.body(Body::empty()).unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected);
    }
    let mut connection = pool.acquire().await.unwrap();
    for (args, valid) in [
        (["example"].as_slice(), true),
        (&["--account", &account.to_string()], true),
        (&[], false),
        (&["--account"], false),
        (&["--account", &Uuid::nil().to_string()], false),
        // The ID of an account is not a name.
        (&[&account.to_string()], false),
    ] {
        let args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
        let found = accounts::from_args(&mut connection, &args).await;
        assert_eq!(found.is_ok(), valid, "{args:?}");
    }
    drop(connection);
    let anonymous = Request::get("/api/jobs").body(Body::empty()).unwrap();
    assert_eq!(
        router.clone().oneshot(anonymous).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let path = format!("/c/{id}/clip.mp4");
    assert_eq!(
        router
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    // Two whole chunks and a partial one.
    let content: Vec<u8> = (0..2 * storage::CHUNK_BYTES + 10)
        .map(|i| (i % 251) as u8)
        .collect();
    let size = content.len();
    publish(&pool, id, &content).await;
    worker::mark_failed(&pool, id, "ambiguous commit")
        .await
        .unwrap();
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE id=$1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(jobs, 0);
    let chunk = storage::CHUNK_BYTES;
    for (range, expected) in [
        ("bytes=2-5".into(), 2..6),
        ("bytes=-3".into(), size - 3..size),
        (format!("bytes={}-", size - 2), size - 2..size),
        (
            format!("bytes={}-{}", chunk - 2, chunk + 1),
            chunk - 2..chunk + 2,
        ),
        (format!("bytes={chunk}-{chunk}"), chunk..chunk + 1),
        ("bytes=0-".into(), 0..size),
    ] {
        let response = router
            .clone()
            .oneshot(
                Request::get(&path)
                    .header("range", range)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()["accept-ranges"], "bytes");
        assert_eq!(response.headers()["x-robots-tag"], "noindex");
        assert_eq!(
            response.headers()["cache-control"],
            "private, max-age=86400"
        );
        assert_eq!(response.headers()["etag"], format!("\"{id}\""));
        assert_eq!(response.headers()["content-type"], "video/mp4");
        assert_eq!(
            response.headers()["content-disposition"],
            format!("inline; filename=\"{id}.mp4\"; filename*=UTF-8''Example.mp4")
        );
        assert_eq!(
            &to_bytes(response.into_body(), size).await.unwrap()[..],
            &content[expected]
        );
    }
    let held = router
        .clone()
        .oneshot(Request::get(&path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(held.status(), StatusCode::OK);
    assert_eq!(
        held.headers()["content-disposition"],
        format!("inline; filename=\"{id}.mp4\"; filename*=UTF-8''Example.mp4")
    );
    assert_eq!(
        router
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    drop(held);
    let r = router
        .clone()
        .oneshot(
            Request::get(&path)
                .header("range", "bytes=99999999-")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(r.headers()["content-range"], format!("bytes */{size}"));
    // A clip has one address, and jobs have no public status.
    for (path, expected) in [
        (format!("/c/{id}/clip.opus"), StatusCode::NOT_FOUND),
        (format!("/api/jobs/{id}"), StatusCode::METHOD_NOT_ALLOWED),
    ] {
        let request = Request::get(path).body(Body::empty()).unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected);
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
    }
    let response = router.clone().oneshot(list(&token, 100)).await.unwrap();
    let body = to_bytes(response.into_body(), 65536).await.unwrap();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let jobs = value["jobs"].as_array().unwrap();
    let job = jobs.iter().find(|job| job["id"] == id.to_string()).unwrap();
    assert_eq!(job["share_url"], format!("/c/{id}"));
    assert_eq!(
        (&job["state"], &job["title"]),
        (&"completed".into(), &"Example".into())
    );
    assert_eq!(job["views"], 0);
    // The share page shows the title, an image and the source.
    let page = |id: Uuid, agent: &str| {
        let request = Request::get(format!("/c/{id}"))
            .header("user-agent", agent)
            .body(Body::empty())
            .unwrap();
        let router = router.clone();
        async move {
            let response = router.oneshot(request).await.unwrap();
            let status = response.status();
            assert!(response.headers().contains_key("content-security-policy"));
            assert_eq!(response.headers()["cache-control"], "no-store");
            assert_eq!(response.headers()["x-robots-tag"], "noindex");
            let body = to_bytes(response.into_body(), 16384).await.unwrap();
            (status, String::from_utf8(body.to_vec()).unwrap())
        }
    };
    let viewed = "SELECT views, last_viewed_at FROM clips WHERE id=$1";
    type Viewed = (i64, chrono::DateTime<chrono::Utc>);
    let before: Viewed = sqlx::query_as(viewed)
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    page(id, "TelegramBot").await;
    let previewed: Viewed = sqlx::query_as(viewed)
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(previewed, before);
    let (status, html) = page(id, "Firefox").await;
    let after: Viewed = sqlx::query_as(viewed)
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(after.0 == 1 && after.1 > before.1);
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("<h1>Example</h1>"));
    assert!(html.contains("0:00–0:01 from"));
    assert!(html.contains("watch?v=abcdefghijk&amp;t=0s"));
    let image = format!("/c/{id}/image.jpg");
    assert!(html.contains(&format!("https://clips.example{image}")));
    for (path, expected) in [
        (image, StatusCode::OK),
        (
            format!("/c/{}/image.jpg", Uuid::new_v4()),
            StatusCode::NOT_FOUND,
        ),
    ] {
        let request = Request::get(path).body(Body::empty()).unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected);
        if expected == StatusCode::OK {
            assert_eq!(response.headers()["content-type"], "image/jpeg");
            assert_eq!(response.headers()["x-robots-tag"], "noindex");
            let body = to_bytes(response.into_body(), 1024).await.unwrap();
            assert_eq!(&body[..], b"image");
        }
    }
    assert_eq!(
        page(Uuid::new_v4(), "Firefox").await.0,
        StatusCode::NOT_FOUND
    );
    let futures = (0..10).map(|_| router.clone().oneshot(submit(true)));
    let results = futures_util::future::join_all(futures).await;
    assert_eq!(
        results
            .iter()
            .filter(|r| r.as_ref().unwrap().status() == StatusCode::ACCEPTED)
            .count(),
        4
    );
    let limited = router.clone().oneshot(submit(true)).await.unwrap();
    let body = to_bytes(limited.into_body(), 4096).await.unwrap();
    let message = String::from_utf8(body.to_vec()).unwrap();
    assert!(message.contains("5 clips per minute"), "{message}");
    assert!(accounts::revoke(&pool, account).await.unwrap());
    for request in [submit(true), list(&token, 5)] {
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    sqlx::query("DELETE FROM clips WHERE id=$1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        router
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM clip_chunks")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    check_invites(&pool, router).await;
}

/// Publish a clip. Its chunks must cover the content exactly and in order.
async fn publish(pool: &PgPool, id: Uuid, content: &[u8]) {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    tokio::fs::write(&path, content).await.unwrap();
    let clip = storage::Clip {
        path,
        thumbnail: Some(b"image".to_vec()),
    };
    storage::publish(pool, id, &clip, i64::MAX).await.unwrap();
    tokio::fs::remove_file(clip.path).await.unwrap();
}

/// Storage is shared fairly by the accounts in use.
async fn check_storage(pool: PgPool) {
    let pool = &pool;
    let a = add_account(pool, "a", "a").await;
    let b = add_account(pool, "b", "b").await;
    let unused = add_account(pool, "unused", "").await;
    // The last value is how many days ago the clip was viewed.
    let clips = [
        (a, 30, 0),
        (a, 20, 7),
        (a, 40, 26),
        (b, 25, 1),
        (b, 10, 47),
        (unused, 15, 200),
    ];
    let ids = clips.map(|_| Uuid::new_v4());
    for (id, (account, bytes, days)) in ids.iter().zip(clips) {
        sqlx::query(
            r#"
            INSERT INTO clips(id,account_id,url,start_ms,end_ms,mode,bytes,created_at,last_viewed_at)
            VALUES ($1, $2, '', 0, 1, 'audio', $3, now(), now() - make_interval(days => $4))
            "#,
        )
        .bind(id)
        .bind(account)
        .bind(bytes)
        .bind(days)
        .execute(pool)
        .await
        .unwrap();
    }
    for (limit, kept) in [
        (140, vec![0, 1, 2, 3, 4, 5]),
        // The unused account goes first, even though it stores the least.
        (139, vec![0, 1, 2, 3, 4]),
        // Then the account that stores the most, starting with its oldest view.
        (100, vec![0, 1, 3, 4]),
        (60, vec![0, 3]),
    ] {
        let mut tx = pool.begin().await.unwrap();
        storage::make_room(&mut tx, limit).await.unwrap();
        tx.commit().await.unwrap();
        let mut left: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM clips")
            .fetch_all(pool)
            .await
            .unwrap();
        let mut expected: Vec<Uuid> = kept.into_iter().map(|i| ids[i]).collect();
        left.sort();
        expected.sort();
        assert_eq!(left, expected, "limit {limit}");
    }
    // Publishing makes room by itself.
    let id = Uuid::new_v4();
    let insert =
        "INSERT INTO jobs(id,url,start_ms,end_ms,mode,account_id) VALUES ($1,'',0,1,'audio',$2)";
    sqlx::query(insert)
        .bind(id)
        .bind(b)
        .execute(pool)
        .await
        .unwrap();
    let path = std::env::temp_dir().join(id.to_string());
    tokio::fs::write(&path, [0; 20]).await.unwrap();
    let clip = storage::Clip {
        path,
        thumbnail: None,
    };
    storage::publish(pool, id, &clip, 50).await.unwrap();
    let left: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM clips ORDER BY bytes")
        .fetch_all(pool)
        .await
        .unwrap();
    assert_eq!(left, [id, ids[0]]);
    // A clip that cannot stay fails, and leaves its job and other clips alone.
    let large = Uuid::new_v4();
    sqlx::query(insert)
        .bind(large)
        .bind(b)
        .execute(pool)
        .await
        .unwrap();
    tokio::fs::write(&clip.path, [0; 45]).await.unwrap();
    assert!(storage::publish(pool, large, &clip, 50).await.is_err());
    let left: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM clips), (SELECT count(*) FROM jobs WHERE id=$1)",
    )
    .bind(large)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(left, (2, 1));
    // A job deleted meanwhile must not become a clip.
    let cancelled = storage::publish(pool, Uuid::new_v4(), &clip, 50).await;
    assert!(cancelled.is_err());
    tokio::fs::remove_file(clip.path).await.unwrap();
}

async fn check_invites(pool: &PgPool, router: axum::Router) {
    let mut connection = pool.acquire().await.unwrap();
    let account = accounts::create(&mut connection, "invited user")
        .await
        .unwrap();
    let mut codes = Vec::new();
    for hours in [24, 24, -1] {
        let (id, link) = invites::issue(&mut connection, account, hours, "https://clips.example")
            .await
            .unwrap();
        let code = link.strip_prefix("https://clips.example/invite#").unwrap();
        codes.push((id, code.to_string()));
    }
    drop(connection);
    let [(id, code), (revoked_id, revoked), (_, expired)] = codes.try_into().unwrap();
    invites::admin(pool, &["revoke".into(), revoked_id.to_string()])
        .await
        .unwrap();
    let page = router
        .clone()
        .oneshot(Request::get("/invite").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(page.headers()["cache-control"], "no-store");
    assert_eq!(page.headers()["referrer-policy"], "no-referrer");
    let page = to_bytes(page.into_body(), 64 * 1024).await.unwrap();
    assert!(std::str::from_utf8(&page)
        .unwrap()
        .contains("ytclip-invite-activate"));
    let redeem = |code: &str, key: &str| {
        Request::post("/api/invites/redeem")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({ "code": code, "key": key }).to_string(),
            ))
            .unwrap()
    };
    let token = auth::generate_token();
    for (code, key, expected) in [
        ("invalid", token.as_str(), StatusCode::NOT_FOUND),
        (&auth::generate_token(), &token, StatusCode::NOT_FOUND),
        (&expired, &token, StatusCode::GONE),
        (&revoked, &token, StatusCode::GONE),
        // An unusable key does not use the invite up.
        (&code, "short", StatusCode::BAD_REQUEST),
    ] {
        let response = router.clone().oneshot(redeem(code, key)).await.unwrap();
        assert_eq!(response.status(), expected);
    }
    // The invite code authorizes enrollment, but it cannot authenticate a clip API request.
    let list_with_invite = Request::get("/api/jobs")
        .header("authorization", format!("Bearer {code}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        router
            .clone()
            .oneshot(list_with_invite)
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    // Two clients cannot share an invite, even at the same time.
    let other = auth::generate_token();
    let (first, second) = tokio::join!(
        router.clone().oneshot(redeem(&code, &token)),
        router.clone().oneshot(redeem(&code, &other)),
    );
    let (first, second) = (first.unwrap(), second.unwrap());
    let (token, other, accepted, refused) = if first.status() == StatusCode::CREATED {
        (&token, &other, first, second)
    } else {
        (&other, &token, second, first)
    };
    assert_eq!(accepted.status(), StatusCode::CREATED);
    assert_eq!(refused.status(), StatusCode::GONE);
    assert_eq!(accepted.headers()["cache-control"], "no-store");
    // A client that missed the response can repeat its request, even when the
    // invite has expired since.
    sqlx::query("UPDATE invites SET expires_at=now() WHERE id=$1")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    for (key, expected) in [(token, StatusCode::CREATED), (other, StatusCode::GONE)] {
        let response = router.clone().oneshot(redeem(&code, key)).await.unwrap();
        assert_eq!(response.status(), expected);
    }
    let redeem_with_key = router.clone().oneshot(redeem(token, token)).await.unwrap();
    assert_eq!(redeem_with_key.status(), StatusCode::NOT_FOUND);
    let stored: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT api_keys.digest, api_keys.account_id FROM invites
         JOIN api_keys ON key_id = api_keys.id WHERE invites.id = $1",
    )
    .bind(id)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(stored, [(auth::digest(token), account)]);
    let list = Request::get("/api/jobs")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        router.clone().oneshot(list).await.unwrap().status(),
        StatusCode::OK
    );
    assert!(invites::admin(pool, &["revoke".into(), id.to_string()])
        .await
        .is_err());
    invites::admin(pool, &["list".into()]).await.unwrap();
    check_devices(pool, &router, account, token).await;
    // A revoked key cannot be activated again.
    let repeated = router.oneshot(redeem(&code, token)).await.unwrap();
    assert_eq!(repeated.status(), StatusCode::GONE);
}

/// Devices share an account, which can be revoked and restored. Leaves only a new one.
async fn check_devices(pool: &PgPool, router: &axum::Router, account: Uuid, first: &str) {
    let send = |path: &str, token: &str, body: serde_json::Value| {
        let method = if path == "/api/jobs" { "GET" } else { "POST" };
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(body.to_string()))
            .unwrap();
        let router = router.clone();
        async move {
            let response = router.oneshot(request).await.unwrap();
            let status = response.status();
            let body = to_bytes(response.into_body(), 8192).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            (status, body)
        }
    };
    let nothing = serde_json::Value::Null;
    let unknown = auth::generate_token();
    let (status, _) = send("/api/invites", &unknown, nothing.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // A device adds two others.
    let mut devices = vec![first.to_string()];
    for _ in 0..2 {
        let (status, body) = send("/api/invites", first, nothing.clone()).await;
        assert_eq!(status, StatusCode::CREATED);
        let link = body["url"].as_str().unwrap();
        let code = link.strip_prefix("https://clips.example/invite#").unwrap();
        let key = auth::generate_token();
        let body = serde_json::json!({ "code": code, "key": key });
        let (status, _) = send("/api/invites/redeem", "", body).await;
        assert_eq!(status, StatusCode::CREATED);
        devices.push(key);
    }
    let short: bool = sqlx::query_scalar(
        "SELECT expires_at <= now() + INTERVAL '1 hour' FROM invites
         ORDER BY created_at DESC LIMIT 1",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(short);
    // All of them see the clips of the account.
    let clip = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO clips(id,account_id,url,start_ms,end_ms,mode,bytes,created_at)
         VALUES ($1,$2,'',0,1,'video',1,now())",
    )
    .bind(clip)
    .bind(account)
    .execute(pool)
    .await
    .unwrap();
    for device in &devices {
        let (status, body) = send("/api/jobs", device, nothing.clone()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["jobs"][0]["id"], clip.to_string());
    }
    // This hour, the account already had three invites from the admin.
    let (status, _) = send("/api/invites", first, nothing.clone()).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    sqlx::query("UPDATE invites SET created_at = created_at - INTERVAL '1 hour'")
        .execute(pool)
        .await
        .unwrap();
    // A device can make a link right before it is revoked.
    let (_, body) = send("/api/invites", &devices[1], nothing.clone()).await;
    let link = body["url"].as_str().unwrap().to_string();
    // Revoking the account leaves none.
    accounts::admin(pool, &["list".into()]).await.unwrap();
    let revoke = |id: Uuid| ["revoke".to_string(), id.to_string()];
    assert!(accounts::admin(pool, &revoke(Uuid::nil())).await.is_err());
    accounts::admin(pool, &revoke(account)).await.unwrap();
    for device in &devices {
        let (status, _) = send("/api/jobs", device, nothing.clone()).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    let code = link.split('#').nth(1).unwrap();
    let body = serde_json::json!({ "code": code, "key": auth::generate_token() });
    let (status, _) = send("/api/invites/redeem", "", body).await;
    assert_eq!(status, StatusCode::GONE);
    // Another invite gives access to its clips again.
    let mut connection = pool.acquire().await.unwrap();
    let args = ["--account".to_string(), account.to_string()];
    let (found, name, _) = accounts::from_args(&mut connection, &args).await.unwrap();
    assert_eq!((found, name.as_str()), (account, "invited user"));
    let (_, link) = invites::issue(&mut connection, found, 24, "https://clips.example")
        .await
        .unwrap();
    drop(connection);
    let code = link.split('#').nth(1).unwrap();
    let key = auth::generate_token();
    let body = serde_json::json!({ "code": code, "key": key });
    let (status, _) = send("/api/invites/redeem", "", body).await;
    assert_eq!(status, StatusCode::CREATED);
    let (_, body) = send("/api/jobs", &key, nothing).await;
    assert_eq!(body["jobs"][0]["id"], clip.to_string());
}
