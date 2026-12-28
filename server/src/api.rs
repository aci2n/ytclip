use crate::{
    auth::{self, Caller},
    config::Config,
    downloads::Downloads,
    invites,
    lookup::Lookups,
    model, share,
};
use axum::{
    extract::{DefaultBodyLimit, FromRequest, Path, Query, State},
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use sqlx::{PgPool, Row};
use std::sync::Arc;
use tokio::sync::{Notify, Semaphore};
use uuid::Uuid;

const BODY_LIMIT: usize = 16 * 1024;

#[derive(Clone)]
pub struct App {
    pub pool: PgPool,
    pub config: Arc<Config>,
    pub downloads: Downloads,
    pub admissions: Arc<Semaphore>,
    /// Requests waiting for a response. Streaming bodies count as downloads.
    pub requests: Arc<Semaphore>,
    /// Tells the worker about new jobs.
    pub submitted: Arc<Notify>,
    pub lookups: Lookups,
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

/// The reverse proxy buffers bodies, so slow ones never get here.
pub async fn read_body<T: serde::de::DeserializeOwned>(
    request: axum::extract::Request,
) -> Result<T, ApiError> {
    let Json(value) = Json::<T>::from_request(request, &())
        .await
        .map_err(|e| error(e.status(), &e.body_text()))?;
    Ok(value)
}

async fn create(
    State(app): State<App>,
    caller: Caller,
    request: axum::extract::Request,
) -> ApiResult {
    let mut request: model::Request = read_body(request).await?;
    request
        .validate(app.config.max_clip_ms)
        .map_err(|e| error(StatusCode::BAD_REQUEST, &e))?;
    auth::submit(&app, &caller, &request).await
}

#[derive(serde::Deserialize)]
struct LookupRequest {
    url: String,
}

/// Look up a video that the caller may clip soon, so that the clip starts faster.
async fn prepare(
    State(app): State<App>,
    caller: Caller,
    request: axum::extract::Request,
) -> ApiResult {
    let request: LookupRequest = read_body(request).await?;
    let url = model::video_url(&request.url).map_err(|e| error(StatusCode::BAD_REQUEST, &e))?;
    if !app.lookups.prepare(caller.account, &url) {
        return Ok(too_many(60, "too many lookups"));
    }
    Ok((StatusCode::ACCEPTED, Json(json!({}))).into_response())
}

fn job_json(row: &sqlx::postgres::PgRow) -> serde_json::Value {
    let id: Uuid = row.get("id");
    let state: String = row.get("state");
    let share_url = (state == "completed").then(|| format!("/c/{id}"));
    json!({
        "id": id,
        "state": state,
        "mode": row.get::<String, _>("mode"),
        "phase": row.get::<String, _>("phase"),
        "progress": row.get::<Option<f64>, _>("progress"),
        "error": row.get::<Option<String>, _>("error"),
        "created_at": row.get::<chrono::DateTime<chrono::Utc>, _>("created_at"),
        "views": row.get::<Option<i64>, _>("views"),
        "share_url": share_url,
    })
}

#[derive(serde::Deserialize)]
struct ListOptions {
    limit: Option<i64>,
}

/// List the jobs and clips of the caller's account, newest first.
async fn list(
    State(app): State<App>,
    caller: Caller,
    Query(options): Query<ListOptions>,
) -> ApiResult {
    let rows = sqlx::query(
        r#"
        SELECT id, state, phase, progress, error, NULL::bigint AS views,
               mode, title, url, start_ms, end_ms, created_at
        FROM jobs
        WHERE account_id = $1
        UNION ALL
        SELECT id, 'completed'::text, 'completed'::text, 100::double precision, NULL::text, views,
               mode, title, url, start_ms, end_ms, created_at
        FROM clips
        WHERE account_id = $1
        ORDER BY created_at DESC, id
        LIMIT $2
        "#,
    )
    .bind(caller.account)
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

/// Delete a clip, or cancel it: the worker stops when a running job disappears.
/// Quotas still count it.
async fn delete(State(app): State<App>, caller: Caller, Path(id): Path<Uuid>) -> ApiResult {
    let mut deleted = 0;
    // In this order, because finishing a job replaces it with a clip.
    for query in [
        "DELETE FROM jobs WHERE id = $1 AND account_id = $2",
        "DELETE FROM clips WHERE id = $1 AND account_id = $2",
    ] {
        deleted += sqlx::query(query)
            .bind(id)
            .bind(caller.account)
            .execute(&app.pool)
            .await
            .map_err(internal)?
            .rows_affected();
    }
    if deleted == 0 {
        return Err(error(StatusCode::NOT_FOUND, "job not found"));
    }
    Ok(Json(json!({ "id": id })).into_response())
}

/// Shed load instead of queueing requests without bound. Downloads read their
/// chunks through the same database pool and fail if they wait too long for it.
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
        // Share pages and the invite guide are public. Redeeming an invite needs
        // its code, and everything else under /api an API key.
        .route("/c/{id}", get(share::page))
        .route("/c/{id}/image.jpg", get(share::image))
        .route("/c/{id}/{file}", get(share::clip))
        .route("/invite", get(invites::page))
        .route("/api/invites", post(invites::add_device))
        .route("/api/invites/redeem", post(invites::redeem))
        .route("/api/jobs", get(list).post(create))
        .route("/api/jobs/{id}", axum::routing::delete(delete))
        .route("/api/lookups", post(prepare))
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
                    .entry("cache-control")
                    .or_insert(HeaderValue::from_static("no-store"));
                response
            },
        ))
        .with_state(app)
}
