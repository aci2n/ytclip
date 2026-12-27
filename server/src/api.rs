use crate::{
    auth::{self, ApiKey},
    config::Config,
    downloads::Downloads,
    media::Format,
    model, share,
    worker::CHUNK_BYTES,
};
use axum::{
    extract::{DefaultBodyLimit, FromRequest, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::json;
use sqlx::{PgPool, Row};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use uuid::Uuid;

const BODY_LIMIT: usize = 16 * 1024;
const BODY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
pub struct App {
    pub pool: PgPool,
    pub config: Arc<Config>,
    pub downloads: Downloads,
    pub admissions: Arc<Semaphore>,
    /// Requests waiting for a response. Streaming bodies count as downloads.
    pub requests: Arc<Semaphore>,
}
pub type ApiError = (StatusCode, Json<serde_json::Value>);
pub type ApiResult = Result<Response, ApiError>;
pub fn error(status: StatusCode, message: &str) -> ApiError {
    (status, Json(json!({"error":message})))
}

pub fn too_many(retry_seconds: u32, message: &str) -> Response {
    (
        StatusCode::TOO_MANY_REQUESTS,
        [("retry-after", retry_seconds.to_string())],
        Json(json!({ "error": message })),
    )
        .into_response()
}

pub fn internal(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "database operation failed");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "database operation failed",
    )
}

async fn create(
    State(app): State<App>,
    ApiKey(key): ApiKey,
    request: axum::extract::Request,
) -> ApiResult {
    let body = Json::<model::Request>::from_request(request, &());
    let Json(mut request) = tokio::time::timeout(BODY_TIMEOUT, body)
        .await
        .map_err(|_| error(StatusCode::REQUEST_TIMEOUT, "request body timed out"))?
        .map_err(|e| error(e.status(), &e.body_text()))?;
    request
        .validate(app.config.max_clip_ms)
        .map_err(|e| error(StatusCode::BAD_REQUEST, &e))?;
    auth::submit(&app, key, &request).await
}

/// Public job details. Never add the source or key here.
fn job_json(row: &sqlx::postgres::PgRow) -> serde_json::Value {
    let id: Uuid = row.get("id");
    let state: String = row.get("state");
    let completed = state == "completed";
    let download_url = completed.then(|| format!("/api/jobs/{id}/clip"));
    let share_url = completed.then(|| format!("/c/{id}"));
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
        "share_url": share_url,
    })
}

#[derive(serde::Deserialize)]
struct ListOptions {
    limit: Option<i64>,
}

/// List the unexpired jobs created with the caller's API key, newest first.
async fn list(
    State(app): State<App>,
    ApiKey(key): ApiKey,
    Query(options): Query<ListOptions>,
) -> ApiResult {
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

/// Delete a clip, or cancel it: the worker stops when a running job disappears.
/// Quotas still count it.
async fn delete(State(app): State<App>, ApiKey(key): ApiKey, Path(id): Path<Uuid>) -> ApiResult {
    let deleted = sqlx::query("DELETE FROM jobs WHERE id = $1 AND key_id = $2")
        .bind(id)
        .bind(key)
        .execute(&app.pool)
        .await
        .map_err(internal)?
        .rows_affected();
    if deleted == 0 {
        return Err(error(StatusCode::NOT_FOUND, "job not found"));
    }
    Ok(Json(json!({ "id": id })).into_response())
}

async fn clip(State(app): State<App>, Path(id): Path<Uuid>, headers: HeaderMap) -> ApiResult {
    let row = sqlx::query(
        r#"
        SELECT state, mode, clip_bytes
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
    if row.get::<String, _>("state") != "completed" {
        return Err(error(StatusCode::CONFLICT, "clip is not ready"));
    }
    let size = row.get::<i64, _>("clip_bytes") as u64;
    let Some(slot) = app.downloads.acquire(id) else {
        return Ok(too_many(5, "download capacity reached"));
    };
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
    let stream = futures_util::stream::try_unfold((start, slot), move |(offset, slot)| {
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
            let chunk = CHUNK_BYTES as u64;
            let count = (end - offset + 1).min(chunk - offset % chunk);
            let bytes: Vec<u8> = tokio::time::timeout_at(
                deadline,
                sqlx::query_scalar(
                    "SELECT substring(content FROM $3 FOR $4) FROM clip_chunks WHERE job_id=$1 AND n=$2",
                )
                .bind(id)
                .bind((offset / chunk) as i32)
                .bind((offset % chunk + 1) as i32)
                .bind(count as i32)
                .fetch_one(&pool),
            )
            .await
            .map_err(std::io::Error::other)?
            .map_err(std::io::Error::other)?;
            if bytes.len() != count as usize {
                return Err(std::io::Error::other("clip expired during download"));
            }
            Ok(Some((bytes, (offset + count, slot))))
        }
    });
    let format = Format::find(row.get("mode")).expect("mode allowed by the database");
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
    h.insert("content-type", format.content_type.parse().unwrap());
    h.insert(
        "content-disposition",
        format!("inline; filename=\"{id}.{}\"", format.extension)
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

/// Shed load instead of queueing requests without bound.
async fn limit_requests(
    State(app): State<App>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let Ok(_permit) = app.requests.try_acquire() else {
        let (status, body) = error(StatusCode::SERVICE_UNAVAILABLE, "server is busy");
        return (status, [("retry-after", "1")], body).into_response();
    };
    next.run(request).await
}

pub fn router(app: App) -> Router {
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
        .route("/c/{id}", get(share::page))
        .route("/c/{id}/image.jpg", get(share::image))
        .route("/api/jobs", get(list).post(create))
        .route("/api/jobs/{id}", get(status).delete(delete))
        .route("/api/jobs/{id}/clip", get(clip))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            limit_requests,
        ))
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
