use crate::{error, internal, ApiError, ApiResult};
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use uuid::Uuid;
pub fn digest(key: &str) -> String {
    format!("{:x}", Sha256::digest(key.as_bytes()))
}

pub async fn admin(pool: &PgPool, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    match args.first().map(String::as_str) {
        Some("issue") => {
            let id = Uuid::new_v4();
            let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
            sqlx::query("INSERT INTO api_keys(id,name,digest) VALUES ($1,$2,$3)")
                .bind(id)
                .bind(args.get(1).map(String::as_str).unwrap_or("default"))
                .bind(digest(&token))
                .execute(pool)
                .await?;
            println!("ID: {id}\nAPI key (save now): {token}");
        }
        Some("revoke") => {
            let id: Uuid = args.get(1).ok_or("key revoke requires UUID")?.parse()?;
            let result = sqlx::query("UPDATE api_keys SET revoked=true WHERE id=$1")
                .bind(id)
                .execute(pool)
                .await?;
            if result.rows_affected() == 0 {
                return Err("key not found".into());
            }
            println!("Revoked {id}");
        }
        _ => return Err("usage: ytclip key issue NAME | key revoke UUID".into()),
    }
    Ok(())
}

fn bearer(headers: &HeaderMap) -> Result<&str, ApiError> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "API key required"))
}

async fn find_key(pool: &PgPool, token: &str) -> Result<Uuid, ApiError> {
    sqlx::query_scalar("SELECT id FROM api_keys WHERE digest = $1 AND NOT revoked")
        .bind(digest(token))
        .fetch_optional(pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "invalid API key"))
}

/// Return the ID of the active API key that authorizes a request.
pub async fn authenticate(pool: &PgPool, headers: &HeaderMap) -> Result<Uuid, ApiError> {
    find_key(pool, bearer(headers)?).await
}

pub async fn submit(
    app: &crate::App,
    headers: &HeaderMap,
    request: &crate::model::Request,
) -> ApiResult {
    let token = bearer(headers)?;
    // Limit admission requests before they can occupy database connections.
    let _permit = match app.admissions.try_acquire() {
        Ok(permit) => permit,
        Err(_) => {
            return Ok((
                StatusCode::TOO_MANY_REQUESTS,
                [("retry-after", "1")],
                axum::Json(serde_json::json!({"error": "submission capacity reached"})),
            )
                .into_response());
        }
    };
    let key = find_key(&app.pool, token).await?;

    let mut tx = app.pool.begin().await.map_err(internal)?;
    // Serialize admissions globally: queue/storage limits must hold across keys.
    sqlx::query("SELECT pg_advisory_xact_lock(789632)")
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    // Recheck under a row lock so revocation cannot race with submission.
    sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM api_keys WHERE id = $1 AND NOT revoked FOR UPDATE",
    )
    .bind(key)
    .fetch_optional(&mut *tx)
    .await
    .map_err(internal)?
    .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "invalid API key"))?;
    let usage = sqlx::query(
        r#"
        SELECT COUNT(*) FILTER (
            WHERE created_at > now() - INTERVAL '1 minute'
        ) AS recent,
        COALESCE(SUM(duration_ms), 0)::bigint AS duration
        FROM submissions
        WHERE key_id = $1
          AND created_at > now() - INTERVAL '24 hours'
        "#,
    )
    .bind(key)
    .fetch_one(&mut *tx)
    .await
    .map_err(internal)?;
    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM jobs WHERE key_id=$1 AND state IN ('queued','running')",
    )
    .bind(key)
    .fetch_one(&mut *tx)
    .await
    .map_err(internal)?;
    let duration = request.end_ms - request.start_ms;
    if usage.get::<i64, _>("recent") >= app.config.key_jobs_per_minute
        || pending >= app.config.key_pending_jobs
        || usage.get::<i64, _>("duration") + duration > app.config.key_daily_ms
    {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            [("retry-after", "60")],
            axum::Json(serde_json::json!({"error":"API key quota exceeded"})),
        )
            .into_response());
    }
    let queued: i64 =
        sqlx::query_scalar("SELECT count(*) FROM jobs WHERE state IN ('queued','running')")
            .fetch_one(&mut *tx)
            .await
            .map_err(internal)?;
    let used: i64 =
        sqlx::query_scalar("SELECT COALESCE(sum(octet_length(content)),0)::bigint FROM clips")
            .fetch_one(&mut *tx)
            .await
            .map_err(internal)?;
    // Reserve a maximum-sized output for every admitted job.
    if queued >= app.config.max_pending_jobs
        || used.saturating_add((queued + 1).saturating_mul(app.config.clip_bytes as i64))
            > app.config.storage_bytes
    {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            [("retry-after", "60")],
            axum::Json(serde_json::json!({"error":"server capacity reached"})),
        )
            .into_response());
    }
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO jobs(id,url,start_ms,end_ms,mode,key_id,title) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    )
    .bind(id)
    .bind(&request.url)
    .bind(request.start_ms)
    .bind(request.end_ms)
    .bind(&request.mode)
    .bind(key)
    .bind(&request.title)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;
    sqlx::query("INSERT INTO submissions(id,key_id,duration_ms) VALUES ($1,$2,$3)")
        .bind(id)
        .bind(key)
        .bind(duration)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    tx.commit().await.map_err(internal)?;
    Ok((
        StatusCode::ACCEPTED,
        axum::Json(serde_json::json!({"id":id,"status_url":format!("/api/jobs/{id}")})),
    )
        .into_response())
}
