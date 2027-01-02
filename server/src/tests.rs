use crate::{
    accounts,
    api::{router, App},
    auth,
    config::Config,
    downloads::Downloads,
    invites,
    lookup::Lookups,
    metrics::{Deletion, Event, Invite, KeyProblem, Limit, Page, Recorder, Transfer},
    storage, worker,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    response::Response,
    Router,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::{future::Future, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use tower::ServiceExt;
use uuid::Uuid;

const CLIP_REQUEST: &str = r#"{
    "url": "https://youtu.be/abcdefghijk",
    "start_ms": 0,
    "end_ms": 1000,
    "title": "Example"
}"#;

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

/// Create an account with one key.
pub(crate) async fn add_account(pool: &PgPool, name: &str, token: &str) -> Uuid {
    let mut connection = pool.acquire().await.unwrap();
    let account = accounts::create(&mut connection, name).await.unwrap();
    auth::issue(&mut connection, account, token).await.unwrap();
    account
}

/// The API on a test database, with one account.
struct Server {
    app: App,
    metrics: Arc<Recorder>,
    router: Router,
    lookups_dir: PathBuf,
    account: Uuid,
    token: String,
}

impl Server {
    async fn start(pool: &PgPool) -> Self {
        let token = auth::generate_token();
        let account = add_account(pool, "test", &token).await;
        let config = Arc::new(Config {
            account_lookups_per_hour: 1,
            ..Config::default()
        });
        let lookups_dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let metrics = Arc::new(Recorder::default());
        let app = App {
            pool: pool.clone(),
            config: config.clone(),
            lookups: Lookups::new("true".into(), lookups_dir.clone(), config, metrics.clone()),
            downloads: Downloads::new(1),
            admissions: Arc::new(Semaphore::new(16)),
            requests: Arc::new(Semaphore::new(64)),
            submitted: Arc::default(),
            metrics: metrics.clone(),
        };
        Self {
            router: router(app.clone()),
            app,
            metrics,
            lookups_dir,
            account,
            token,
        }
    }

    async fn send(&self, request: Request<Body>) -> Response {
        self.router.clone().oneshot(request).await.unwrap()
    }

    /// Get something public.
    async fn get(&self, path: &str) -> Response {
        self.send(request("GET", path, None, "")).await
    }

    async fn get_with(&self, path: &str, header: &'static str, value: &str) -> Response {
        let mut request = request("GET", path, None, "");
        request.headers_mut().insert(header, value.parse().unwrap());
        self.send(request).await
    }

    async fn submit(&self) -> Response {
        self.send(submission(Some(&self.token), CLIP_REQUEST)).await
    }

    /// The caller's newest jobs and clips.
    async fn list(&self, token: &str) -> Vec<Value> {
        let response = self
            .send(request("GET", "/api/jobs", Some(token), ""))
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        json_body(response).await["jobs"]
            .as_array()
            .unwrap()
            .clone()
    }

    async fn redeem(&self, code: &str, key: &str) -> Response {
        let body = json!({ "code": code, "key": key }).to_string();
        self.send(request("POST", "/api/invites/redeem", None, body))
            .await
    }
}

fn request(method: &str, path: &str, token: Option<&str>, body: impl Into<Body>) -> Request<Body> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    request.body(body.into()).unwrap()
}

fn submission(token: Option<&str>, body: impl Into<Body>) -> Request<Body> {
    request("POST", "/api/jobs", token, body)
}

async fn json_body(response: Response) -> Value {
    let body = to_bytes(response.into_body(), 65536).await.unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn code(link: &str) -> &str {
    link.strip_prefix("https://clips.example/invite#").unwrap()
}

async fn add_job(pool: &PgPool, account: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, account_id, url, start_ms, end_ms, title)
        VALUES ($1, $2, 'https://www.youtube.com/watch?v=abcdefghijk', 0, 1000, 'Example')
        "#,
    )
    .bind(id)
    .bind(account)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Publish a clip. Its chunks must cover the content exactly and in order.
async fn publish(pool: &PgPool, id: Uuid, content: &[u8]) {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    tokio::fs::write(&path, content).await.unwrap();
    let clip = storage::Clip {
        path,
        thumbnail: Some(b"image".to_vec()),
    };
    storage::publish(pool, id, &clip, i64::MAX, &Recorder::default())
        .await
        .unwrap();
    tokio::fs::remove_file(clip.path).await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn requests_need_a_key_and_capacity() {
    with_database(check_access).await;
}

async fn check_access(pool: PgPool) {
    let server = Server::start(&pool).await;
    let token = Some(server.token.as_str());
    for anonymous in [
        submission(None, CLIP_REQUEST),
        request("GET", "/api/jobs", None, ""),
    ] {
        let response = server.send(anonymous).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    // Invalid keys are rejected without waiting for the body.
    let body = Body::from_stream(futures_util::stream::pending::<Result<Vec<u8>, String>>());
    let stalled = server.send(submission(None, body));
    let response = tokio::time::timeout(Duration::from_secs(2), stalled)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let large = format!("{CLIP_REQUEST}{}", " ".repeat(16 * 1024));
    let response = server.send(submission(token, large)).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let slots = server.app.requests.acquire_many(64).await.unwrap();
    let busy = server.submit().await;
    assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
    drop(slots);
    let slots = server.app.admissions.acquire_many(16).await.unwrap();
    let busy = server.submit().await;
    assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(busy.headers()["retry-after"], "1");
    drop(slots);

    // Unknown keys must not wait for the global admission lock.
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(789632)")
        .execute(&mut *lock)
        .await
        .unwrap();
    let unknown = auth::generate_token();
    let invalid = server.send(submission(Some(&unknown), CLIP_REQUEST));
    let response = tokio::time::timeout(Duration::from_secs(2), invalid)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    lock.rollback().await.unwrap();

    // The key works until its account is revoked.
    assert_eq!(server.submit().await.status(), StatusCode::ACCEPTED);
    assert!(accounts::revoke(&pool, server.account).await.unwrap());
    for revoked in [
        submission(token, CLIP_REQUEST),
        request("GET", "/api/jobs?limit=5", token, ""),
    ] {
        let response = server.send(revoked).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn advance_lookups_are_limited() {
    with_database(check_lookups).await;
}

/// Advance lookups need a key, accept only YouTube videos and are limited.
async fn check_lookups(pool: PgPool) {
    let server = Server::start(&pool).await;
    let unknown = auth::generate_token();
    for (token, url, status) in [
        (&unknown, "https://youtu.be/abcdefghijk", 401),
        (&server.token, "https://example.com/abcdefghijk", 400),
        (&server.token, "https://youtu.be/abcdefghijk", 202),
        (
            &server.token,
            "https://www.youtube.com/shorts/lmnopqrstuv",
            429,
        ),
    ] {
        let body = json!({ "url": url }).to_string();
        let response = server
            .send(request("POST", "/api/lookups", Some(token), body))
            .await;
        assert_eq!(response.status(), status, "{url}");
    }
    let _ = tokio::fs::remove_dir_all(server.lookups_dir).await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn submissions_are_limited() {
    with_database(check_submissions).await;
}

async fn check_submissions(pool: PgPool) {
    let server = Server::start(&pool).await;
    // Submitting also removes outdated rows.
    for outdated in [
        r#"
        INSERT INTO submissions (id, account_id, duration_ms, created_at)
        VALUES (gen_random_uuid(), $1, 9999999, now() - INTERVAL '25 hours')
        "#,
        r#"
        INSERT INTO jobs (id, account_id, url, start_ms, end_ms, state, failed_at)
        VALUES (gen_random_uuid(), $1, '', 0, 1, 'failed', now() - INTERVAL '8 days')
        "#,
    ] {
        sqlx::query(outdated)
            .bind(server.account)
            .execute(&pool)
            .await
            .unwrap();
    }
    let response = server.submit().await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert!(server.metrics.has(Event::Submitted { clip_ms: 1000 }));
    let accepted = |event: &Event| {
        matches!(
            event,
            Event::Request { method: "POST", route, status: 202, .. } if route == "/api/jobs"
        )
    };
    assert_eq!(server.metrics.count(accepted), 1);
    let rows: (i64, i64) =
        sqlx::query_as("SELECT (SELECT count(*) FROM submissions), (SELECT count(*) FROM jobs)")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(rows, (1, 1));
    let id: Uuid = json_body(response).await["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(id.get_version_num(), 4);

    // One clip of a second was accepted. Each of these limits refuses another.
    let other = auth::generate_token();
    add_account(&pool, "other", &other).await;
    let defaults = Config::default();
    let pending = Config {
        account_pending_jobs: 1,
        ..defaults.clone()
    };
    let daily = Config {
        account_daily_ms: 1999,
        ..defaults.clone()
    };
    let global = Config {
        max_pending_jobs: 1,
        ..defaults
    };
    for (config, token, reason) in [
        (pending, &server.token, "1 unfinished clips"),
        (daily.clone(), &server.token, "clip minutes in 24 hours"),
        (global, &other, "waiting on the server"),
    ] {
        assert_refused(&server, config, token, reason).await;
    }
    // Deleting the clip does not give its minutes back.
    let path = format!("/api/jobs/{id}");
    let deleted = server
        .send(request("DELETE", &path, Some(&server.token), ""))
        .await;
    assert_eq!(deleted.status(), StatusCode::OK);
    assert_refused(&server, daily, &server.token, "clip minutes in 24 hours").await;

    // Four more reach the limit, even at the same time. The deleted one counts.
    let responses = futures_util::future::join_all((0..10).map(|_| server.submit())).await;
    let accepted = responses
        .iter()
        .filter(|response| response.status() == StatusCode::ACCEPTED)
        .count();
    assert_eq!(accepted, 4);
    let limited = json_body(server.submit().await).await;
    let message = limited["error"].as_str().unwrap();
    assert!(message.contains("5 clips per minute"), "{message}");
}

/// Submit a clip to the server with other limits, which must refuse it.
async fn assert_refused(server: &Server, config: Config, token: &str, reason: &str) {
    let app = App {
        config: Arc::new(config),
        ..server.app.clone()
    };
    let submission = submission(Some(token), CLIP_REQUEST);
    let response = router(app).oneshot(submission).await.unwrap();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS, "{reason}");
    assert!(response.headers().contains_key("retry-after"));
    let body = json_body(response).await;
    let message = body["error"].as_str().unwrap();
    assert!(message.contains(reason), "{message}");
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn accounts_manage_only_their_own_jobs() {
    with_database(check_jobs).await;
}

async fn check_jobs(pool: PgPool) {
    let server = Server::start(&pool).await;
    let token = &server.token;
    let other = &auth::generate_token();
    let other_account = add_account(&pool, "other", other).await;
    // Accounts list only their own jobs, newest first.
    let submitted = json_body(server.submit().await).await;
    let id: Uuid = submitted["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(submitted["share_url"], format!("/c/{id}"));
    let newer = add_job(&pool, server.account).await;
    let foreign = add_job(&pool, other_account).await;
    for (token, expected) in [(token, vec![newer, id]), (other, vec![foreign])] {
        let jobs = server.list(token).await;
        let ids: Vec<Uuid> = jobs
            .iter()
            .map(|job| job["id"].as_str().unwrap().parse().unwrap())
            .collect();
        assert_eq!(ids, expected);
        if let Some(job) = jobs.iter().find(|job| job["id"] == id.to_string()) {
            assert_eq!(job["title"], "Example");
            assert_eq!(job["end_ms"], 1000);
        }
    }
    // A finished job stays in the list as a clip.
    publish(&pool, id, b"clip").await;
    let jobs = server.list(token).await;
    let job = jobs.iter().find(|job| job["id"] == id.to_string()).unwrap();
    assert_eq!(job["share_url"], format!("/c/{id}"));
    assert_eq!(
        (&job["state"], &job["title"]),
        (&"completed".into(), &"Example".into())
    );
    assert_eq!(job["views"], 0);
    // Only the account that created a job or a clip can get or delete it.
    let share_page = format!("/c/{id}");
    assert_eq!(server.get(&share_page).await.status(), StatusCode::OK);
    let jobs = server.list(token).await;
    for id in [newer, id] {
        let path = format!("/api/jobs/{id}");
        let response = server.send(request("GET", &path, Some(token), "")).await;
        let listed = jobs.iter().find(|job| job["id"] == id.to_string());
        assert_eq!(Some(&json_body(response).await), listed);
        for (method, token, expected) in [
            ("GET", None, StatusCode::UNAUTHORIZED),
            ("GET", Some(other), StatusCode::NOT_FOUND),
            ("DELETE", None, StatusCode::UNAUTHORIZED),
            ("DELETE", Some(other), StatusCode::NOT_FOUND),
            ("DELETE", Some(token), StatusCode::OK),
            ("DELETE", Some(token), StatusCode::NOT_FOUND),
            ("GET", Some(token), StatusCode::NOT_FOUND),
        ] {
            let token = token.map(String::as_str);
            let response = server.send(request(method, &path, token, "")).await;
            assert_eq!(response.status(), expected);
        }
    }
    assert_eq!(
        server.get(&share_page).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(server.list(other).await.len(), 1);
    for event in [
        Event::KeyRejected(KeyProblem::Missing),
        Event::PageShown(Page::View),
        Event::PageShown(Page::Missing),
        Event::Deleted(Deletion::JobByUser, 1),
        Event::Deleted(Deletion::ClipByUser, 1),
    ] {
        assert!(server.metrics.has(event.clone()), "{event:?}");
    }
    // IDs are secret, and must not end up in metrics.
    let leak = |event: &Event| format!("{event:?}").contains(&id.to_string());
    assert_eq!(server.metrics.count(leak), 0);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn accounts_are_found_from_arguments() {
    with_database(check_arguments).await;
}

async fn check_arguments(pool: PgPool) {
    let account = add_account(&pool, "test", "").await;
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
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn media_supports_ranges() {
    with_database(check_media).await;
}

async fn check_media(pool: PgPool) {
    let server = Server::start(&pool).await;
    let id = add_job(&pool, server.account).await;
    let path = format!("/c/{id}/clip.mp4");
    assert_eq!(server.get(&path).await.status(), StatusCode::NOT_FOUND);
    // Two whole chunks and a partial one.
    let content: Vec<u8> = (0..2 * storage::CHUNK_BYTES + 10)
        .map(|i| (i % 251) as u8)
        .collect();
    let size = content.len();
    publish(&pool, id, &content).await;
    // A late failure must not affect a published clip.
    assert_eq!(
        worker::mark_failed(&pool, id, "ambiguous commit")
            .await
            .unwrap(),
        Some(size as i64)
    );
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE id = $1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(jobs, 0);
    let chunk = storage::CHUNK_BYTES;
    for (range, expected) in [
        ("bytes=2-5".to_string(), 2..6),
        ("bytes=-3".into(), size - 3..size),
        (format!("bytes={}-", size - 2), size - 2..size),
        (
            format!("bytes={}-{}", chunk - 2, chunk + 1),
            chunk - 2..chunk + 2,
        ),
        (format!("bytes={chunk}-{chunk}"), chunk..chunk + 1),
        ("bytes=0-".into(), 0..size),
    ] {
        let response = server.get_with(&path, "range", &range).await;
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
    let held = server.get(&path).await;
    assert_eq!(held.status(), StatusCode::OK);
    assert_eq!(
        held.headers()["content-disposition"],
        format!("inline; filename=\"{id}.mp4\"; filename*=UTF-8''Example.mp4")
    );
    let refused = server.get(&path).await;
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(server.metrics.has(Event::Refused(Limit::Downloads)));
    // The client leaves after the first chunk.
    let mut stream = held.into_body().into_data_stream();
    stream.next().await.unwrap().unwrap();
    drop(stream);
    assert!(server.metrics.has(Event::Transferred {
        outcome: Transfer::CutOff,
        bytes: chunk as u64,
    }));
    assert!(server.metrics.has(Event::Transferred {
        outcome: Transfer::Finished,
        bytes: size as u64,
    }));
    // The body of a HEAD request is not sent.
    let transfers = || {
        server
            .metrics
            .count(|event| matches!(event, Event::Transferred { .. }))
    };
    let before = transfers();
    let response = server.send(request("HEAD", &path, None, "")).await;
    assert_eq!(response.status(), StatusCode::OK);
    drop(response);
    assert_eq!(transfers(), before);
    let response = server.get_with(&path, "range", "bytes=99999999-").await;
    assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        response.headers()["content-range"],
        format!("bytes */{size}")
    );
    // A clip has one address.
    let response = server.get(&format!("/c/{id}/clip.webm")).await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(response.headers()["referrer-policy"], "no-referrer");
    // Deleting a clip also deletes its chunks.
    sqlx::query("DELETE FROM clips WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(server.get(&path).await.status(), StatusCode::NOT_FOUND);
    let chunks: i64 = sqlx::query_scalar("SELECT count(*) FROM clip_chunks")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(chunks, 0);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn share_pages_show_the_clip_and_count_views() {
    with_database(check_share_page).await;
}

async fn check_share_page(pool: PgPool) {
    let server = Server::start(&pool).await;
    let id = add_job(&pool, server.account).await;
    let page = async |id: Uuid, agent: &str| {
        let path = format!("/c/{id}");
        let response = server.get_with(&path, "user-agent", agent).await;
        let status = response.status();
        assert!(response.headers().contains_key("content-security-policy"));
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(response.headers()["x-robots-tag"], "noindex");
        let body = to_bytes(response.into_body(), 16384).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    };
    // The link works before the clip is ready.
    let response = server.get(&format!("/c/{id}")).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(response.headers().contains_key("retry-after"));
    let (_, html) = page(id, "Firefox").await;
    assert!(html.contains("<h1>Example</h1>"));
    assert!(html.contains("http-equiv=\"refresh\""));
    assert!(!html.contains("og:"));
    let failed = add_job(&pool, server.account).await;
    sqlx::query("UPDATE jobs SET state = 'failed', error = 'Secret reason' WHERE id = $1")
        .bind(failed)
        .execute(&pool)
        .await
        .unwrap();
    let (status, html) = page(failed, "Firefox").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(html.contains("could not be made"));
    assert!(!html.contains("Secret reason") && !html.contains("refresh"));

    publish(&pool, id, b"clip").await;
    let viewed = "SELECT views, last_viewed_at FROM clips WHERE id = $1";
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
        let response = server.get(&path).await;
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
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn storage_is_shared_fairly() {
    with_database(check_storage).await;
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
            INSERT INTO clips (id, account_id, url, start_ms, end_ms, bytes, created_at,
                               last_viewed_at)
            VALUES ($1, $2, '', 0, 1, $3, now(), now() - make_interval(days => $4))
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
    let id = add_job(pool, b).await;
    let path = std::env::temp_dir().join(id.to_string());
    tokio::fs::write(&path, [0; 20]).await.unwrap();
    let clip = storage::Clip {
        path,
        thumbnail: None,
    };
    let metrics = Recorder::default();
    storage::publish(pool, id, &clip, 50, &metrics)
        .await
        .unwrap();
    assert!(metrics.has(Event::Deleted(Deletion::ClipForRoom, 1)));
    let left: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM clips ORDER BY bytes")
        .fetch_all(pool)
        .await
        .unwrap();
    assert_eq!(left, [id, ids[0]]);
    // A clip that cannot stay fails, and leaves its job and other clips alone.
    let large = add_job(pool, b).await;
    tokio::fs::write(&clip.path, [0; 45]).await.unwrap();
    assert!(storage::publish(pool, large, &clip, 50, &metrics)
        .await
        .is_err());
    let left: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM clips), (SELECT count(*) FROM jobs WHERE id = $1)",
    )
    .bind(large)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(left, (2, 1));
    // A job deleted meanwhile must not become a clip.
    let cancelled = storage::publish(pool, Uuid::new_v4(), &clip, 50, &metrics).await;
    assert!(cancelled.is_err());
    tokio::fs::remove_file(clip.path).await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn invites_add_one_key() {
    with_database(check_invites).await;
}

async fn check_invites(pool: PgPool) {
    let server = Server::start(&pool).await;
    let mut connection = pool.acquire().await.unwrap();
    let account = accounts::create(&mut connection, "invited user")
        .await
        .unwrap();
    let mut codes = Vec::new();
    for hours in [24, 24, -1] {
        let (id, link) = invites::issue(&mut connection, account, hours, "https://clips.example")
            .await
            .unwrap();
        codes.push((id, code(&link).to_string()));
    }
    drop(connection);
    let [(id, code), (revoked_id, revoked), (_, expired)] = codes.try_into().unwrap();
    invites::admin(&pool, &["revoke".into(), revoked_id.to_string()])
        .await
        .unwrap();
    let page = server.get("/invite").await;
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(page.headers()["cache-control"], "no-store");
    assert_eq!(page.headers()["referrer-policy"], "no-referrer");
    let policy = page.headers()["content-security-policy"].to_str().unwrap();
    assert!(policy.contains("frame-ancestors 'none'"));
    assert!(policy.contains("img-src 'self'"));
    let page = to_bytes(page.into_body(), 64 * 1024).await.unwrap();
    assert!(std::str::from_utf8(&page)
        .unwrap()
        .contains("id=\"activate\""));
    for (path, expected) in [
        (
            "/invite/clipper.webp",
            include_bytes!("../../doc/clipper.webp").as_slice(),
        ),
        (
            "/invite/clip.webp",
            include_bytes!("../../doc/clip.webp").as_slice(),
        ),
    ] {
        assert!(std::str::from_utf8(&page).unwrap().contains(path));
        let image = server.get(path).await;
        assert_eq!(image.status(), StatusCode::OK);
        assert_eq!(image.headers()["content-type"], "image/webp");
        assert_eq!(
            to_bytes(image.into_body(), expected.len()).await.unwrap(),
            expected
        );
    }
    assert_eq!(
        server.get("/invite/missing.webp").await.status(),
        StatusCode::NOT_FOUND
    );
    let token = auth::generate_token();
    for (code, key, expected) in [
        ("invalid", token.as_str(), StatusCode::NOT_FOUND),
        (&auth::generate_token(), &token, StatusCode::NOT_FOUND),
        (&expired, &token, StatusCode::GONE),
        (&revoked, &token, StatusCode::GONE),
        // An unusable key does not use the invite up.
        (&code, "short", StatusCode::BAD_REQUEST),
    ] {
        let response = server.redeem(code, key).await;
        assert_eq!(response.status(), expected);
    }
    // The invite code authorizes enrollment, but it cannot authenticate a clip API request.
    let list_with_invite = request("GET", "/api/jobs", Some(&code), "");
    let response = server.send(list_with_invite).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    // Two clients cannot share an invite, even at the same time.
    let other = auth::generate_token();
    let (first, second) = tokio::join!(server.redeem(&code, &token), server.redeem(&code, &other));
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
    sqlx::query("UPDATE invites SET expires_at = now() WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    for (key, expected) in [(token, StatusCode::CREATED), (other, StatusCode::GONE)] {
        let response = server.redeem(&code, key).await;
        assert_eq!(response.status(), expected);
    }
    let redeem_with_key = server.redeem(token, token).await;
    assert_eq!(redeem_with_key.status(), StatusCode::NOT_FOUND);
    let stored: Vec<(String, Uuid)> = sqlx::query_as(
        r#"
        SELECT api_keys.digest, api_keys.account_id
        FROM invites
        JOIN api_keys ON key_id = api_keys.id
        WHERE invites.id = $1
        "#,
    )
    .bind(id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(stored, [(auth::digest(token), account)]);
    assert!(server.list(token).await.is_empty());
    assert!(invites::admin(&pool, &["revoke".into(), id.to_string()])
        .await
        .is_err());
    invites::admin(&pool, &["list".into()]).await.unwrap();
    // A revoked key cannot be activated again.
    assert!(accounts::revoke(&pool, account).await.unwrap());
    let repeated = server.redeem(&code, token).await;
    assert_eq!(repeated.status(), StatusCode::GONE);
    // Repeated requests did not count.
    let redeemed = |event: &Event| *event == Event::Invite(Invite::Redeemed);
    assert_eq!(server.metrics.count(redeemed), 1);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn devices_share_an_account() {
    with_database(check_devices).await;
}

/// Devices share an account, which can be revoked and restored.
async fn check_devices(pool: PgPool) {
    let server = Server::start(&pool).await;
    let account = server.account;
    let first = &server.token;
    let invite = |token: &str| server.send(request("POST", "/api/invites", Some(token), ""));
    let unknown = invite(&auth::generate_token()).await;
    assert_eq!(unknown.status(), StatusCode::UNAUTHORIZED);
    // Invites from the admin count towards the hourly limit too.
    let mut connection = pool.acquire().await.unwrap();
    for _ in 0..3 {
        invites::issue(&mut connection, account, 24, "https://clips.example")
            .await
            .unwrap();
    }
    drop(connection);
    // A device adds two others.
    let mut devices = vec![first.clone()];
    for _ in 0..2 {
        let response = invite(first).await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = json_body(response).await;
        let key = auth::generate_token();
        let redeemed = server
            .redeem(code(body["url"].as_str().unwrap()), &key)
            .await;
        assert_eq!(redeemed.status(), StatusCode::CREATED);
        devices.push(key);
    }
    let short: bool = sqlx::query_scalar(
        r#"
        SELECT expires_at <= now() + INTERVAL '1 hour'
        FROM invites
        ORDER BY created_at DESC
        LIMIT 1
        "#,
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(short);
    // All of them see the clips of the account.
    let clip = add_job(&pool, account).await;
    publish(&pool, clip, b"clip").await;
    for device in &devices {
        assert_eq!(server.list(device).await[0]["id"], clip.to_string());
    }
    // With the three from the admin, these were five invites within an hour.
    let limited = invite(first).await;
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
    sqlx::query("UPDATE invites SET created_at = created_at - INTERVAL '1 hour'")
        .execute(&pool)
        .await
        .unwrap();
    // A device can make a link right before it is revoked.
    let body = json_body(invite(&devices[1]).await).await;
    let link = body["url"].as_str().unwrap();
    // Revoking the account leaves none.
    accounts::admin(&pool, &["list".into()]).await.unwrap();
    let revoke = |id: Uuid| ["revoke".to_string(), id.to_string()];
    assert!(accounts::admin(&pool, &revoke(Uuid::nil())).await.is_err());
    accounts::admin(&pool, &revoke(account)).await.unwrap();
    for device in &devices {
        let response = server
            .send(request("GET", "/api/jobs", Some(device), ""))
            .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let redeemed = server.redeem(code(link), &auth::generate_token()).await;
    assert_eq!(redeemed.status(), StatusCode::GONE);
    // Another invite gives access to its clips again.
    let mut connection = pool.acquire().await.unwrap();
    let args = ["--account".to_string(), account.to_string()];
    let (found, name, _) = accounts::from_args(&mut connection, &args).await.unwrap();
    assert_eq!((found, name.as_str()), (account, "test"));
    let (_, link) = invites::issue(&mut connection, found, 24, "https://clips.example")
        .await
        .unwrap();
    drop(connection);
    let key = auth::generate_token();
    let redeemed = server.redeem(code(&link), &key).await;
    assert_eq!(redeemed.status(), StatusCode::CREATED);
    assert_eq!(server.list(&key).await[0]["id"], clip.to_string());
}

async fn check_pages(pool: PgPool) {
    let server = Server::start(&pool).await;
    let other = add_account(&pool, "other", &auth::generate_token()).await;
    for (account, count) in [(server.account, 61), (other, 5)] {
        sqlx::query(
            r#"
            INSERT INTO clips (id, account_id, url, start_ms, end_ms, bytes, created_at)
            SELECT gen_random_uuid(), $1, '', n, n + 1, 1, now() - make_interval(secs => n)
            FROM generate_series(1, $2) AS n
            "#,
        )
        .bind(account)
        .bind(count)
        .execute(&pool)
        .await
        .unwrap();
    }
    // An unfinished job is on the first page, however old it is.
    assert_eq!(server.submit().await.status(), StatusCode::ACCEPTED);
    sqlx::query("UPDATE jobs SET created_at = now() - INTERVAL '1 day'")
        .execute(&pool)
        .await
        .unwrap();
    let page = async |path: String| {
        let response = server
            .send(request("GET", &path, Some(&server.token), ""))
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        let starts: Vec<_> = body["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|job| job["start_ms"].as_i64().unwrap())
            .collect();
        (starts, body["next"].clone())
    };
    let (starts, next) = page("/api/jobs".into()).await;
    assert_eq!(starts, (1..=10).chain([0]).collect::<Vec<_>>());
    // The clip where the next page starts can be deleted in the meantime.
    sqlx::query("DELETE FROM clips WHERE start_ms = 11")
        .execute(&pool)
        .await
        .unwrap();
    let (starts, next) = page(format!("/api/jobs?from={next}")).await;
    assert_eq!(starts, (12..=61).collect::<Vec<_>>());
    assert_eq!(next, Value::Null);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn all_clips_can_be_listed() {
    with_database(check_pages).await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn video_only_migration_preserves_video_and_quotas() {
    with_database(check_video_only_migration).await;
}

async fn check_video_only_migration(pool: PgPool) {
    use sqlx::Executor;
    let mut tx = pool.begin().await.unwrap();
    // Exercise the migration on the old schema, including actual media chunks.
    tx.execute("CREATE SCHEMA old_version; SET LOCAL search_path TO old_version;")
        .await
        .unwrap();
    for migration in [
        include_str!("../migrations/001_init.sql"),
        include_str!("../migrations/002_drop_job_phase.sql"),
    ] {
        tx.execute(migration).await.unwrap();
    }
    tx.execute(
        r#"
        INSERT INTO accounts (id, name) VALUES (gen_random_uuid(), 'test');
        INSERT INTO jobs (id, account_id, url, start_ms, end_ms, mode)
        SELECT gen_random_uuid(), id, mode, 0, 1000, mode
        FROM accounts CROSS JOIN (VALUES ('video'), ('audio')) AS kinds(mode);
        INSERT INTO clips (id, account_id, url, start_ms, end_ms, mode, bytes, created_at)
        SELECT gen_random_uuid(), id, mode, 0, 1000, mode, 1, now()
        FROM accounts CROSS JOIN (VALUES ('video'), ('audio')) AS kinds(mode);
        INSERT INTO clip_chunks (clip_id, n, content)
        SELECT id, 0, decode('01', 'hex') FROM clips;
        INSERT INTO submissions (id, account_id, duration_ms)
        SELECT id, account_id, 1000 FROM jobs;
        "#,
    )
    .await
    .unwrap();
    tx.execute(include_str!("../migrations/003_video_only.sql"))
        .await
        .unwrap();
    for table in ["jobs", "clips"] {
        let urls: Vec<String> = sqlx::query_scalar(&format!("SELECT url FROM {table}"))
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        assert_eq!(urls, ["video"]);
    }
    let remaining: (i64, i64, i64) = sqlx::query_as(
        r#"
        SELECT (SELECT count(*) FROM clip_chunks),
               (SELECT count(*) FROM submissions),
               (SELECT count(*) FROM information_schema.columns
                WHERE table_schema = 'old_version' AND column_name = 'mode')
        "#,
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(remaining, (1, 2, 0));
    tx.rollback().await.unwrap();
}
