use crate::{
    api::{router, App},
    auth,
    config::Config,
    downloads::Downloads,
    worker,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use sqlx::PgPool;
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn database_api() {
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
    let checks = pool.clone();
    let result = tokio::spawn(async move {
        check_chunk_migration(&checks).await;
        check_api(checks).await;
    })
    .await;
    pool.close().await;
    sqlx::query(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .execute(&admin)
        .await
        .unwrap();
    result.unwrap();
}

/// Clips stored before chunking must survive the upgrade unchanged.
async fn check_chunk_migration(pool: &PgPool) {
    let mut migrator = sqlx::migrate!();
    let all = migrator.migrations.clone();
    migrator.migrations = all.iter().filter(|m| m.version < 5).cloned().collect();
    migrator.run(pool).await.unwrap();
    let mut clips = Vec::new();
    for size in [1, 1024 * 1024, 1024 * 1024 + 1, 60_000_000] {
        let id = Uuid::new_v4();
        let content: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
        sqlx::query("INSERT INTO jobs(id,url,start_ms,end_ms,mode) VALUES ($1,'',0,1,'video')")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO clips(job_id,content) VALUES ($1,$2)")
            .bind(id)
            .bind(&content)
            .execute(pool)
            .await
            .unwrap();
        clips.push((id, content));
    }
    migrator.migrations = all;
    // Production limits how long statements can take.
    let options = pool.connect_options().as_ref().clone();
    let limited = PgPool::connect_with(options.options([("statement_timeout", "100ms")]))
        .await
        .unwrap();
    migrator.run(&limited).await.unwrap();
    limited.close().await;
    for (id, content) in clips {
        let (size, stored): (i64, Vec<u8>) = sqlx::query_as(
            r#"
            SELECT clip_bytes, string_agg(content, ''::bytea ORDER BY n)
            FROM jobs JOIN clip_chunks ON job_id = id
            WHERE id = $1
            GROUP BY id
            "#,
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(size, content.len() as i64);
        assert!(stored == content);
    }
    sqlx::query("DELETE FROM jobs").execute(pool).await.unwrap();
}

async fn check_api(pool: PgPool) {
    let token = "a".repeat(64);
    let key = Uuid::new_v4();
    sqlx::query("INSERT INTO api_keys(id,name,digest) VALUES ($1,'test',$2)")
        .bind(key)
        .bind(auth::digest(&token))
        .execute(&pool)
        .await
        .unwrap();
    let app = App {
        pool: pool.clone(),
        config: Arc::new(Config::default()),
        downloads: Downloads::new(1),
        admissions: Arc::new(Semaphore::new(16)),
        requests: Arc::new(Semaphore::new(64)),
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

    let response = router.clone().oneshot(submit(true)).await.unwrap();
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let value: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    let id: Uuid = value["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(id.get_version_num(), 4);
    // Keys list only their own unexpired jobs, newest first.
    let other = "c".repeat(64);
    let other_key = Uuid::new_v4();
    sqlx::query("INSERT INTO api_keys(id,name,digest) VALUES ($1,'other',$2)")
        .bind(other_key)
        .bind(auth::digest(&other))
        .execute(&pool)
        .await
        .unwrap();
    let [newer, expired, foreign] = [(); 3].map(|_| Uuid::new_v4());
    for (job, owner, lifetime) in [(newer, key, 1), (expired, key, -1), (foreign, other_key, 1)] {
        sqlx::query(
            r#"
            INSERT INTO jobs(id,url,start_ms,end_ms,mode,state,key_id,created_at,expires_at)
            VALUES ($1, 'https://youtu.be/abcdefghijk', 0, 1000, 'video', 'failed', $2,
                    now() + INTERVAL '1 minute', now() + $3 * INTERVAL '1 hour')
            "#,
        )
        .bind(job)
        .bind(owner)
        .bind(lifetime)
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
    // Only the key that created a job can delete it.
    let doomed = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO jobs(id,url,start_ms,end_ms,mode,key_id) VALUES ($1,'',0,1,'video',$2)",
    )
    .bind(doomed)
    .bind(key)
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
    for (args, valid) in [
        (["list"].as_slice(), true),
        (&["issue"], false),
        (&["issue", "example"], true),
    ] {
        let args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
        assert_eq!(auth::admin(&pool, &args).await.is_ok(), valid);
    }
    let anonymous = Request::get("/api/jobs").body(Body::empty()).unwrap();
    assert_eq!(
        router.clone().oneshot(anonymous).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let path = format!("/api/jobs/{id}/clip");
    assert_eq!(
        router
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    // Two whole chunks and a partial one.
    let content: Vec<u8> = (0..2 * worker::CHUNK_BYTES + 10)
        .map(|i| (i % 251) as u8)
        .collect();
    let size = content.len();
    worker::tests::test_publish(&pool, id, &content).await;
    worker::mark_failed(&pool, id, "ambiguous commit")
        .await
        .unwrap();
    let state: String = sqlx::query_scalar("SELECT state FROM jobs WHERE id=$1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(state, "completed");
    let chunk = worker::CHUNK_BYTES;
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
        assert_eq!(response.headers()["content-type"], "video/mp4");
        assert_eq!(
            response.headers()["content-disposition"],
            format!("inline; filename=\"{id}.mp4\"")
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
        format!("inline; filename=\"{id}.mp4\"")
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
    let response = router
        .clone()
        .oneshot(
            Request::get(format!("/api/jobs/{id}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["referrer-policy"], "no-referrer");
    let body = to_bytes(response.into_body(), 4096).await.unwrap();
    let public: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let mut fields: Vec<_> = public.as_object().unwrap().keys().collect();
    fields.sort();
    assert_eq!(
        fields,
        [
            "created_at",
            "download_url",
            "error",
            "expires_at",
            "finished_at",
            "id",
            "mode",
            "phase",
            "progress",
            "share_url",
            "state",
        ]
    );
    // The share page shows the title only if the creator chose to.
    let page = |id: Uuid| {
        let request = Request::get(format!("/c/{id}"))
            .body(Body::empty())
            .unwrap();
        let router = router.clone();
        async move {
            let response = router.oneshot(request).await.unwrap();
            let status = response.status();
            assert!(response.headers().contains_key("content-security-policy"));
            let body = to_bytes(response.into_body(), 16384).await.unwrap();
            (status, String::from_utf8(body.to_vec()).unwrap())
        }
    };
    let (status, html) = page(id).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Shared clip") && !html.contains("Example"));
    assert!(!html.contains("abcdefghijk"));
    sqlx::query("UPDATE jobs SET share_title = true WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(page(id).await.1.contains("<h1>Example</h1>"));
    assert_eq!(page(Uuid::new_v4()).await.0, StatusCode::NOT_FOUND);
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
    sqlx::query("UPDATE api_keys SET revoked=true WHERE id=$1")
        .bind(key)
        .execute(&pool)
        .await
        .unwrap();
    for request in [submit(true), list(&token, 5)] {
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    sqlx::query("UPDATE jobs SET expires_at=now()-interval '1 second' WHERE id=$1")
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
    sqlx::query("DELETE FROM jobs WHERE expires_at<=now()")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM clip_chunks")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    worker::tests::test_queue(pool).await;
}
