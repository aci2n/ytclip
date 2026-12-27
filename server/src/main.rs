mod auth;
mod cookies;
mod model;
mod network;
mod worker;
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::json;
use sqlx::{PgPool, Row};
use std::sync::Arc;
use tokio::sync::Semaphore;
use uuid::Uuid;
#[derive(Clone)]
pub struct App {
    pool: PgPool,
    max_ms: i64,
    downloads: Arc<Semaphore>,
    admissions: Arc<Semaphore>,
    limits: Limits,
}
type ApiError = (StatusCode, Json<serde_json::Value>);
type ApiResult = Result<Response, ApiError>;
fn error(status: StatusCode, message: &str) -> ApiError {
    (status, Json(json!({"error":message})))
}

fn internal(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "database operation failed");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "database operation failed",
    )
}

#[derive(Clone)]
struct Limits {
    per_minute: i64,
    pending: i64,
    daily_ms: i64,
    queue: i64,
    storage: i64,
    clip_bytes: i64,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            per_minute: number("KEY_JOBS_PER_MINUTE", 5) as i64,
            pending: number("KEY_PENDING_JOBS", 20) as i64,
            daily_ms: number("KEY_DAILY_SECONDS", 1800) as i64 * 1000,
            queue: number("MAX_PENDING_JOBS", 100) as i64,
            storage: number("MAX_STORAGE_BYTES", 10_000_000_000) as i64,
            clip_bytes: number("MAX_CLIP_BYTES", 100_000_000) as i64,
        }
    }
}

async fn create(
    State(app): State<App>,
    headers: HeaderMap,
    Json(mut request): Json<model::Request>,
) -> ApiResult {
    request
        .validate(app.max_ms)
        .map_err(|e| error(StatusCode::BAD_REQUEST, &e))?;
    auth::submit(&app, &headers, &request).await
}

/// Public job details. Never add the source, title or key here.
fn job_json(row: &sqlx::postgres::PgRow) -> serde_json::Value {
    let id: Uuid = row.get("id");
    let state: String = row.get("state");
    let download_url = (state == "completed").then(|| format!("/api/jobs/{id}/clip"));
    json!({
        "id": id,
        "state": state,
        "mode": row.get::<String, _>("mode"),
        "phase": row.get::<String, _>("phase"),
        "progress": row.get::<Option<f64>, _>("progress"),
        "error": row.get::<Option<String>, _>("error"),
        "created_at": row.get::<chrono::DateTime<chrono::Utc>, _>("created_at"),
        "finished_at": row.get::<Option<chrono::DateTime<chrono::Utc>>, _>("finished_at"),
        "expires_at": row.get::<Option<chrono::DateTime<chrono::Utc>>, _>("expires_at"),
        "download_url": download_url,
    })
}

#[derive(serde::Deserialize)]
struct ListOptions {
    limit: Option<i64>,
}

/// List the unexpired jobs created with the caller's API key, newest first.
async fn list(
    State(app): State<App>,
    Query(options): Query<ListOptions>,
    headers: HeaderMap,
) -> ApiResult {
    let key = auth::authenticate(&app.pool, &headers).await?;
    let rows = sqlx::query(
        r#"
        SELECT id, state, mode, phase, progress, error,
               created_at, finished_at, expires_at,
               title, url, start_ms, end_ms
        FROM jobs
        WHERE key_id = $1
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY created_at DESC, id
        LIMIT $2
        "#,
    )
    .bind(key)
    .bind(options.limit.unwrap_or(20).clamp(1, 100))
    .fetch_all(&app.pool)
    .await
    .map_err(internal)?;
    let jobs: Vec<_> = rows
        .iter()
        .map(|row| {
            let mut job = job_json(row);
            job["title"] = json!(row.get::<Option<String>, _>("title"));
            job["url"] = json!(row.get::<String, _>("url"));
            job["start_ms"] = json!(row.get::<i64, _>("start_ms"));
            job["end_ms"] = json!(row.get::<i64, _>("end_ms"));
            job
        })
        .collect();
    Ok(Json(json!({ "jobs": jobs })).into_response())
}

async fn status(State(app): State<App>, Path(id): Path<Uuid>) -> ApiResult {
    let row = sqlx::query(
        r#"
        SELECT id, state, mode, phase, progress, error,
               created_at, finished_at, expires_at
        FROM jobs
        WHERE id = $1
          AND (expires_at IS NULL OR expires_at > now())
        "#,
    )
    .bind(id)
    .fetch_optional(&app.pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| error(StatusCode::NOT_FOUND, "job not found"))?;
    Ok(Json(job_json(&row)).into_response())
}

async fn clip(State(app): State<App>, Path(id): Path<Uuid>, headers: HeaderMap) -> ApiResult {
    let permit = app
        .downloads
        .clone()
        .try_acquire_owned()
        .map_err(|_| error(StatusCode::TOO_MANY_REQUESTS, "download capacity reached"))?;
    let row = sqlx::query(
        r#"
        SELECT j.state, j.mode, octet_length(c.content)::bigint AS size
        FROM jobs j
        LEFT JOIN clips c ON c.job_id = j.id
        WHERE j.id = $1
          AND (j.expires_at IS NULL OR j.expires_at > now())
        "#,
    )
    .bind(id)
    .fetch_optional(&app.pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| error(StatusCode::NOT_FOUND, "job not found"))?;
    if row.get::<String, _>("state") != "completed" {
        return Err(error(StatusCode::CONFLICT, "clip is not ready"));
    }
    let size = row.get::<i64, _>("size") as u64;
    let range = headers.get("range");
    let (start, end) = if let Some(range) = range {
        match range
            .to_str()
            .ok()
            .and_then(|r| model::byte_range(r, size).ok())
        {
            Some(r) => r,
            None => {
                return Ok((
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [
                        ("content-range", format!("bytes */{size}")),
                        ("accept-ranges", "bytes".into()),
                    ],
                )
                    .into_response())
            }
        }
    } else {
        (0, size - 1)
    };
    let pool = app.pool.clone();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(900);
    let stream = futures_util::stream::try_unfold((start, permit), move |(offset, permit)| {
        let pool = pool.clone();
        async move {
            if offset > end {
                return Ok::<_, std::io::Error>(None);
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "download timed out",
                ));
            }
            let count = (end - offset + 1).min(1024 * 1024);
            let bytes: Vec<u8> = tokio::time::timeout_at(
                deadline,
                sqlx::query_scalar(
                    "SELECT substring(content FROM $2 FOR $3) FROM clips WHERE job_id=$1",
                )
                .bind(id)
                .bind((offset + 1) as i32)
                .bind(count as i32)
                .fetch_one(&pool),
            )
            .await
            .map_err(std::io::Error::other)?
            .map_err(std::io::Error::other)?;
            if bytes.len() != count as usize {
                return Err(std::io::Error::other("clip expired during download"));
            }
            Ok(Some((bytes, (offset + count, permit))))
        }
    });
    let audio = row.get::<String, _>("mode") == "audio";
    let mut response = (
        if range.is_some() {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        },
        axum::body::Body::from_stream(stream),
    )
        .into_response();
    let h = response.headers_mut();
    h.insert(
        "content-length",
        (end - start + 1).to_string().parse().unwrap(),
    );
    h.insert("accept-ranges", "bytes".parse().unwrap());
    h.insert(
        "content-type",
        if audio { "audio/ogg" } else { "video/mp4" }
            .parse()
            .unwrap(),
    );
    h.insert(
        "content-disposition",
        format!(
            "inline; filename=\"{id}.{}\"",
            if audio { "opus" } else { "mp4" }
        )
        .parse()
        .unwrap(),
    );
    if range.is_some() {
        h.insert(
            "content-range",
            format!("bytes {start}-{end}/{size}").parse().unwrap(),
        );
    }
    Ok(response)
}

fn number(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .map(|v| v.parse::<u64>().expect("invalid positive integer setting"))
        .unwrap_or(default)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("ytclip=info")),
        )
        .init();
    let url = if let Ok(file) = std::env::var("DATABASE_URL_FILE") {
        std::fs::read_to_string(file)?.trim().to_string()
    } else {
        std::env::var("DATABASE_URL")?
    };
    let pool = PgPool::connect(&url).await?;
    sqlx::migrate!().run(&pool).await?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "key") {
        return auth::admin(&pool, &args[1..]).await;
    }
    let max_ms = number("MAX_CLIP_SECONDS", 120)
        .checked_mul(1000)
        .filter(|n| *n > 0 && *n <= i64::MAX as u64)
        .expect("invalid clip duration") as i64;
    for (name, default, max) in [
        ("ACTIVE_DOWNLOADS", 1, 32),
        ("MAX_DOWNLOADS", 4, 128),
        ("MAX_CLIP_BYTES", 100_000_000, 1_000_000_000),
        ("JOB_TIMEOUT_SECONDS", 900, 86400),
        ("KEY_JOBS_PER_MINUTE", 5, 10000),
        ("KEY_PENDING_JOBS", 20, 10000),
        ("KEY_DAILY_SECONDS", 1800, 86400000),
        ("MAX_PENDING_JOBS", 100, 100000),
        ("MAX_STORAGE_BYTES", 10_000_000_000, 1_000_000_000_000),
    ] {
        let value = number(name, default);
        assert!(value > 0 && value <= max, "invalid {name}");
    }
    for program in ["yt-dlp", "ffmpeg", "ffprobe", "node"] {
        let flag = if program == "ffmpeg" || program == "ffprobe" {
            "-version"
        } else {
            "--version"
        };
        if !tokio::process::Command::new(program)
            .arg(flag)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .await?
            .success()
        {
            return Err(format!("{program} unavailable").into());
        }
    }
    let app = App {
        pool: pool.clone(),
        max_ms,
        downloads: Arc::new(Semaphore::new(number("MAX_DOWNLOADS", 4) as usize)),
        admissions: Arc::new(Semaphore::new(4)),
        limits: Limits::default(),
    };
    let mut worker = tokio::spawn(worker::run(pool));
    let router = router(app);
    let listener = tokio::net::TcpListener::bind(
        std::env::var("LISTEN_ADDR").unwrap_or("127.0.0.1:8080".into()),
    )
    .await?;
    let server = axum::serve(
        network::TimedListener::new(listener, std::time::Duration::from_secs(30)),
        router,
    )
    .with_graceful_shutdown(async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    });
    tokio::select! {
        result = server => { result?; }
        _ = &mut worker => { return Err("download worker stopped".into()); }
    }
    worker.abort();
    let _ = worker.await;
    Ok(())
}

fn router(app: App) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route(
            "/readyz",
            get(|State(app): State<App>| async move {
                sqlx::query("SELECT 1")
                    .execute(&app.pool)
                    .await
                    .map(|_| "ok")
                    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
            }),
        )
        .route("/api/jobs", get(list).post(create))
        .route("/api/jobs/{id}", get(status))
        .route("/api/jobs/{id}/clip", get(clip))
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert("referrer-policy", "no-referrer".parse().unwrap());
                response
                    .headers_mut()
                    .insert("x-content-type-options", "nosniff".parse().unwrap());
                response
                    .headers_mut()
                    .insert("cache-control", "no-store".parse().unwrap());
                response
            },
        ))
        .with_state(app)
}

#[cfg(test)]
mod tests;
