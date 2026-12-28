use crate::api::{error, internal, too_many, ApiError, ApiResult, App};
use axum::{
    extract::FromRequestParts,
    http::{request::Parts, StatusCode},
    response::IntoResponse,
};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, Row};
use std::time::Duration;
use uuid::Uuid;
pub fn digest(key: &str) -> String {
    format!("{:x}", Sha256::digest(key.as_bytes()))
}

pub fn generate_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

pub fn valid_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Store a key, of which the database only keeps the digest.
pub async fn issue(
    connection: &mut PgConnection,
    name: &str,
    token: &str,
) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO api_keys(id,name,digest) VALUES ($1,$2,$3)")
        .bind(id)
        .bind(name)
        .bind(digest(token))
        .execute(connection)
        .await?;
    Ok(id)
}

pub async fn admin(pool: &PgPool, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    match args.first().map(String::as_str) {
        Some("issue") => {
            let name = args.get(1).ok_or("key issue requires a name")?;
            let token = generate_token();
            let id = issue(&mut *pool.acquire().await?, name, &token).await?;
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
        Some("list") => {
            let keys = sqlx::query(
                r#"
                SELECT id, name, revoked,
                       COALESCE(submitted, 0) AS submitted,
                       COALESCE(seconds, 0) AS seconds,
                       COALESCE(stored, 0) AS stored,
                       COALESCE(megabytes, 0) AS megabytes
                FROM api_keys
                LEFT JOIN (
                    SELECT key_id, count(*) AS submitted,
                           sum(duration_ms)::bigint / 1000 AS seconds
                    FROM submissions
                    WHERE created_at > now() - INTERVAL '24 hours'
                    GROUP BY key_id
                ) recent ON recent.key_id = id
                LEFT JOIN (
                    SELECT key_id, count(*) AS stored,
                           (sum(bytes) / 1000000)::float8 AS megabytes
                    FROM clips
                    GROUP BY key_id
                ) storage ON storage.key_id = id
                ORDER BY name, id
                "#,
            )
            .fetch_all(pool)
            .await?;
            println!(
                "{:36}  STATUS   CLIPS/24H  SECONDS/24H  STORED  STORED MB  NAME",
                "ID"
            );
            for key in keys {
                println!(
                    "{}  {:7}  {:9}  {:11}  {:6}  {:9.1}  {}",
                    key.get::<Uuid, _>("id"),
                    if key.get("revoked") {
                        "revoked"
                    } else {
                        "active"
                    },
                    key.get::<i64, _>("submitted"),
                    key.get::<i64, _>("seconds"),
                    key.get::<i64, _>("stored"),
                    key.get::<f64, _>("megabytes"),
                    key.get::<String, _>("name"),
                );
            }
        }
        _ => return Err("usage: ytclip key issue NAME | key list | key revoke UUID".into()),
    }
    Ok(())
}

/// The ID of the active API key that authorizes a request. As an extractor, it
/// rejects a request before its body is read.
pub struct ApiKey(pub Uuid);

impl FromRequestParts<App> for ApiKey {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self, ApiError> {
        let token = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .filter(|v| valid_token(v))
            .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "API key required"))?;
        sqlx::query_scalar("SELECT id FROM api_keys WHERE digest = $1 AND NOT revoked")
            .bind(digest(token))
            .fetch_optional(&app.pool)
            .await
            .map_err(internal)?
            .map(Self)
            .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "invalid API key"))
    }
}

pub async fn submit(app: &App, key: Uuid, request: &crate::model::Request) -> ApiResult {
    // Limit admissions before they can occupy database connections.
    let wait = tokio::time::timeout(Duration::from_secs(1), app.admissions.acquire());
    let Ok(_permit) = wait.await else {
        return Ok(too_many(1, "submission capacity reached"));
    };

    let mut tx = app.pool.begin().await.map_err(internal)?;
    // Serialize admissions globally: queue limits must hold across keys.
    sqlx::query("SELECT pg_advisory_xact_lock(789632)")
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    // Recheck under a row lock so revocation cannot race with submission. The
    // weaker lock does not wait for clips being stored, which reference the key.
    sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM api_keys WHERE id = $1 AND NOT revoked FOR NO KEY UPDATE",
    )
    .bind(key)
    .fetch_optional(&mut *tx)
    .await
    .map_err(internal)?
    .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "invalid API key"))?;
    for outdated in [
        "DELETE FROM submissions WHERE created_at < now() - INTERVAL '24 hours'",
        "DELETE FROM jobs WHERE failed_at < now() - INTERVAL '7 days'",
    ] {
        sqlx::query(outdated)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
    }
    let usage = sqlx::query(
        r#"
        SELECT COUNT(*) FILTER (
            WHERE created_at > now() - INTERVAL '1 minute'
        ) AS recent,
        COALESCE(SUM(duration_ms), 0)::bigint AS duration
        FROM submissions
        WHERE key_id = $1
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
    if usage.get::<i64, _>("recent") >= app.config.key_jobs_per_minute {
        let limit = app.config.key_jobs_per_minute;
        return Ok(too_many(
            60,
            &format!("Limit of {limit} clips per minute reached. Wait a minute"),
        ));
    }
    if pending >= app.config.key_pending_jobs {
        let limit = app.config.key_pending_jobs;
        return Ok(too_many(
            60,
            &format!("Limit of {limit} unfinished clips reached. Wait for one to finish"),
        ));
    }
    if usage.get::<i64, _>("duration") + duration > app.config.key_daily_ms {
        let minutes = app.config.key_daily_ms / 60_000;
        return Ok(too_many(
            3600,
            &format!("Limit of {minutes} clip minutes in 24 hours reached. Try again later"),
        ));
    }
    let queued: i64 =
        sqlx::query_scalar("SELECT count(*) FROM jobs WHERE state IN ('queued','running')")
            .fetch_one(&mut *tx)
            .await
            .map_err(internal)?;
    if queued >= app.config.max_pending_jobs {
        return Ok(too_many(60, "server capacity reached"));
    }
    let id = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs(id,url,start_ms,end_ms,mode,key_id,title)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        "#,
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
    app.submitted.notify_one();
    Ok((
        StatusCode::ACCEPTED,
        axum::Json(serde_json::json!({"id": id})),
    )
        .into_response())
}
