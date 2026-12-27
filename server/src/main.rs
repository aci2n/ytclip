mod model;
mod worker;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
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
}
type ApiResult = Result<Response, (StatusCode, Json<serde_json::Value>)>;
fn error(status: StatusCode, message: &str) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(json!({"error":message})))
}
fn internal(e: sqlx::Error) -> (StatusCode, Json<serde_json::Value>) {
    tracing::error!(error=%e, "database operation failed");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "database operation failed",
    )
}
async fn create(State(app): State<App>, Json(mut request): Json<model::Request>) -> ApiResult {
    request
        .validate(app.max_ms)
        .map_err(|e| error(StatusCode::BAD_REQUEST, &e))?;
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO jobs(id,url,start_ms,end_ms,mode,precise) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(id)
        .bind(request.url)
        .bind(request.start_ms)
        .bind(request.end_ms)
        .bind(request.mode)
        .bind(request.precise)
        .execute(&app.pool)
        .await
        .map_err(internal)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"id":id,"status_url":format!("/api/jobs/{id}")})),
    )
        .into_response())
}
async fn status(State(app): State<App>, Path(id): Path<Uuid>) -> ApiResult {
    let row = sqlx::query("SELECT state,phase,progress,error,created_at,finished_at,expires_at FROM jobs WHERE id=$1 AND (expires_at IS NULL OR expires_at>now())").bind(id).fetch_optional(&app.pool).await.map_err(internal)?.ok_or_else(||error(StatusCode::NOT_FOUND,"job not found"))?;
    let state: String = row.get("state");
    Ok(Json(json!({"id":id,"state":state,"phase":row.get::<String,_>("phase"),"progress":row.get::<Option<f64>,_>("progress"),"error":row.get::<Option<String>,_>("error"),"created_at":row.get::<chrono::DateTime<chrono::Utc>,_>("created_at"),"finished_at":row.get::<Option<chrono::DateTime<chrono::Utc>>,_>("finished_at"),"expires_at":row.get::<Option<chrono::DateTime<chrono::Utc>>,_>("expires_at"),"download_url":if state=="completed" {Some(format!("/api/jobs/{id}/clip"))}else{None}})).into_response())
}
async fn clip(State(app): State<App>, Path(id): Path<Uuid>, headers: HeaderMap) -> ApiResult {
    let _permit = app.downloads.acquire().await.unwrap();
    let row=sqlx::query("SELECT j.state,j.mode,octet_length(c.content)::bigint AS size FROM jobs j LEFT JOIN clips c ON c.job_id=j.id WHERE j.id=$1 AND (j.expires_at IS NULL OR j.expires_at>now())").bind(id).fetch_optional(&app.pool).await.map_err(internal)?.ok_or_else(||error(StatusCode::NOT_FOUND,"job not found"))?;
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
    let bytes: Vec<u8> =
        sqlx::query_scalar("SELECT substring(content FROM $2 FOR $3) FROM clips WHERE job_id=$1")
            .bind(id)
            .bind((start + 1) as i32)
            .bind((end - start + 1) as i32)
            .fetch_optional(&app.pool)
            .await
            .map_err(internal)?
            .ok_or_else(|| error(StatusCode::NOT_FOUND, "clip expired"))?;
    let audio = row.get::<String, _>("mode") == "audio";
    let mut response = (
        if range.is_some() {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        },
        bytes,
    )
        .into_response();
    let h = response.headers_mut();
    h.insert("accept-ranges", "bytes".parse().unwrap());
    h.insert(
        "content-type",
        if audio { "audio/ogg" } else { "video/webm" }
            .parse()
            .unwrap(),
    );
    h.insert(
        "content-disposition",
        format!(
            "attachment; filename=\"{id}.{}\"",
            if audio { "opus" } else { "webm" }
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
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();
    let url = if let Ok(file) = std::env::var("DATABASE_URL_FILE") {
        std::fs::read_to_string(file)?.trim().to_string()
    } else {
        std::env::var("DATABASE_URL")?
    };
    let pool = PgPool::connect(&url).await?;
    sqlx::migrate!().run(&pool).await?;
    let max_ms = number("MAX_CLIP_SECONDS", 120)
        .checked_mul(1000)
        .filter(|n| *n > 0 && *n <= i64::MAX as u64)
        .expect("invalid clip duration") as i64;
    let app = App {
        pool: pool.clone(),
        max_ms,
        downloads: Arc::new(Semaphore::new(1)),
    };
    let worker = tokio::spawn(worker::run(pool));
    let router = Router::new()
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
        .route("/api/jobs", post(create))
        .route("/api/jobs/{id}", get(status))
        .route("/api/jobs/{id}/clip", get(clip))
        .with_state(app);
    let listener = tokio::net::TcpListener::bind(
        std::env::var("LISTEN_ADDR").unwrap_or("127.0.0.1:8080".into()),
    )
    .await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    worker.abort();
    let _ = worker.await;
    Ok(())
}
