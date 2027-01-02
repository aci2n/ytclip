use crate::{
    config::Config,
    downloads::Downloads,
    invites, jobs,
    lookup::Lookups,
    metrics::{Event, Limit, Metrics},
    share,
};
use axum::{
    extract::{DefaultBodyLimit, FromRequest, MatchedPath, State},
    http::{HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use sqlx::PgPool;
use std::{sync::Arc, time::Instant};
use tokio::sync::{Notify, Semaphore};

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
    pub metrics: Arc<dyn Metrics>,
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
        "The server could not complete the request",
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

/// Shed load instead of queueing requests without bound. Downloads read their
/// chunks through the same database pool and fail if they wait too long for it.
async fn limit_requests(
    State(app): State<App>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let Ok(_permit) = app.requests.try_acquire() else {
        app.metrics.record(Event::Refused(Limit::Requests));
        let (status, body) = error(StatusCode::SERVICE_UNAVAILABLE, "The server is busy");
        return (status, [("retry-after", "1")], body).into_response();
    };
    next.run(request).await
}

async fn count_requests(
    State(app): State<App>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let started = Instant::now();
    let method = match *request.method() {
        Method::GET => "GET",
        Method::HEAD => "HEAD",
        Method::POST => "POST",
        Method::DELETE => "DELETE",
        _ => "other",
    };
    let route = request.extensions().get::<MatchedPath>();
    let route = route.map_or("other", MatchedPath::as_str).to_string();
    let response = next.run(request).await;
    app.metrics.record(Event::Request {
        method,
        route,
        status: response.status().as_u16(),
        duration: started.elapsed(),
    });
    response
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
        .route("/c/{id}/clip.mp4", get(share::clip))
        .route("/invite", get(invites::page))
        .route("/invite/{image}", get(invites::screenshot))
        .route("/api/invites", post(invites::add_device))
        .route("/api/invites/redeem", post(invites::redeem))
        .route("/api/jobs", get(jobs::list).post(jobs::create))
        .route("/api/jobs/{id}", get(jobs::get).delete(jobs::delete))
        .route("/api/lookups", post(jobs::prepare))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            limit_requests,
        ))
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            count_requests,
        ))
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert("referrer-policy", "no-referrer".parse().unwrap());
                response
                    .headers_mut()
                    .insert("x-content-type-options", "nosniff".parse().unwrap());
                // Share links are for the people who get them, not for search.
                response
                    .headers_mut()
                    .insert("x-robots-tag", "noindex".parse().unwrap());
                response
                    .headers_mut()
                    .entry("cache-control")
                    .or_insert(HeaderValue::from_static("no-store"));
                response
            },
        ))
        .with_state(app)
}
