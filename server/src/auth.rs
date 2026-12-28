use crate::{
    accounts,
    api::{error, internal, too_many, ApiError, ApiResult, App},
};
use axum::{
    extract::FromRequestParts,
    http::{request::Parts, StatusCode},
    response::IntoResponse,
};
use chrono::{DateTime, Utc};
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

/// Add a key to an account. The database only keeps its digest.
pub async fn issue(
    connection: &mut PgConnection,
    account: Uuid,
    token: &str,
) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO api_keys(id,account_id,digest) VALUES ($1,$2,$3)")
        .bind(id)
        .bind(account)
        .bind(digest(token))
        .execute(connection)
        .await?;
    Ok(id)
}

pub async fn admin(pool: &PgPool, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let usage = "usage: ytclip key issue (NAME | --account UUID) | key list | key revoke UUID";
    match args.first().map(String::as_str) {
        Some("issue") => {
            let mut tx = pool.begin().await?;
            let (account, name, rest) = accounts::from_args(&mut tx, &args[1..]).await?;
            if !rest.is_empty() {
                return Err(usage.into());
            }
            let token = generate_token();
            let id = issue(&mut tx, account, &token).await?;
            tx.commit().await?;
            println!("Account: {account} ({name})\nID: {id}\nAPI key (save now): {token}");
        }
        Some("revoke") if args.len() == 2 => {
            let id: Uuid = args[1].parse()?;
            let account = sqlx::query_scalar("SELECT account_id FROM api_keys WHERE id = $1")
                .bind(id)
                .fetch_optional(pool)
                .await?
                .ok_or("key not found")?;
            accounts::revoke(pool, account, Some(id)).await?;
            println!("Revoked key {id} and unused invites of its account");
        }
        Some("list") if args.len() == 1 => {
            let keys = sqlx::query(
                r#"
                SELECT api_keys.id, account_id, api_keys.created_at, revoked, name
                FROM api_keys
                JOIN accounts ON accounts.id = account_id
                ORDER BY name, account_id, api_keys.created_at
                "#,
            )
            .fetch_all(pool)
            .await?;
            println!(
                "{:36}  STATUS   {:20}  {:36}  NAME",
                "ID", "CREATED (UTC)", "ACCOUNT ID"
            );
            for key in keys {
                println!(
                    "{}  {:7}  {}  {}  {}",
                    key.get::<Uuid, _>("id"),
                    if key.get("revoked") {
                        "revoked"
                    } else {
                        "active"
                    },
                    key.get::<DateTime<Utc>, _>("created_at")
                        .format("%Y-%m-%d %H:%M:%SZ"),
                    key.get::<Uuid, _>("account_id"),
                    key.get::<String, _>("name"),
                );
            }
        }
        _ => return Err(usage.into()),
    }
    Ok(())
}

/// Who sent a request, according to its API key. As an extractor, it rejects a
/// request without an active key before its body is read.
pub struct Caller {
    pub account: Uuid,
    key: Uuid,
}

impl Caller {
    /// Check the key again and keep it from being revoked until the transaction
    /// ends.
    pub async fn recheck(&self, connection: &mut PgConnection) -> Result<(), ApiError> {
        sqlx::query("SELECT id FROM api_keys WHERE id = $1 AND NOT revoked FOR SHARE")
            .bind(self.key)
            .fetch_optional(connection)
            .await
            .map_err(internal)?
            .map(|_| ())
            .ok_or_else(invalid_key)
    }
}

fn invalid_key() -> ApiError {
    error(StatusCode::UNAUTHORIZED, "invalid API key")
}

impl FromRequestParts<App> for Caller {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self, ApiError> {
        let token = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .filter(|v| valid_token(v))
            .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "API key required"))?;
        let key =
            sqlx::query("SELECT id, account_id FROM api_keys WHERE digest = $1 AND NOT revoked")
                .bind(digest(token))
                .fetch_optional(&app.pool)
                .await
                .map_err(internal)?
                .ok_or_else(invalid_key)?;
        Ok(Self {
            account: key.get("account_id"),
            key: key.get("id"),
        })
    }
}

pub async fn submit(app: &App, caller: &Caller, request: &crate::model::Request) -> ApiResult {
    // Limit admissions before they can occupy database connections.
    let wait = tokio::time::timeout(Duration::from_secs(1), app.admissions.acquire());
    let Ok(_permit) = wait.await else {
        return Ok(too_many(1, "submission capacity reached"));
    };

    let mut tx = app.pool.begin().await.map_err(internal)?;
    // Serialize admissions globally: queue limits must hold across accounts.
    sqlx::query("SELECT pg_advisory_xact_lock(789632)")
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    // The key can have been revoked while this waited.
    caller.recheck(&mut tx).await?;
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
        WHERE account_id = $1
        "#,
    )
    .bind(caller.account)
    .fetch_one(&mut *tx)
    .await
    .map_err(internal)?;
    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM jobs WHERE account_id=$1 AND state IN ('queued','running')",
    )
    .bind(caller.account)
    .fetch_one(&mut *tx)
    .await
    .map_err(internal)?;
    let duration = request.end_ms - request.start_ms;
    if usage.get::<i64, _>("recent") >= app.config.account_jobs_per_minute {
        let limit = app.config.account_jobs_per_minute;
        return Ok(too_many(
            60,
            &format!("Limit of {limit} clips per minute reached. Wait a minute"),
        ));
    }
    if pending >= app.config.account_pending_jobs {
        let limit = app.config.account_pending_jobs;
        return Ok(too_many(
            60,
            &format!("Limit of {limit} unfinished clips reached. Wait for one to finish"),
        ));
    }
    if usage.get::<i64, _>("duration") + duration > app.config.account_daily_ms {
        let minutes = app.config.account_daily_ms / 60_000;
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
        INSERT INTO jobs(id,url,start_ms,end_ms,mode,account_id,title)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        "#,
    )
    .bind(id)
    .bind(&request.url)
    .bind(request.start_ms)
    .bind(request.end_ms)
    .bind(&request.mode)
    .bind(caller.account)
    .bind(&request.title)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;
    sqlx::query("INSERT INTO submissions(id,account_id,duration_ms) VALUES ($1,$2,$3)")
        .bind(id)
        .bind(caller.account)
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
