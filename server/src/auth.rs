use crate::{
    api::{error, internal, ApiError, App},
    metrics::{Event, KeyProblem},
};
use axum::{
    extract::FromRequestParts,
    http::{request::Parts, StatusCode},
};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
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
    sqlx::query("INSERT INTO api_keys (id, account_id, digest) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(account)
        .bind(digest(token))
        .execute(connection)
        .await?;
    Ok(id)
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
            .ok_or_else(|| {
                app.metrics.record(Event::KeyRejected(KeyProblem::Missing));
                error(StatusCode::UNAUTHORIZED, "API key required")
            })?;
        let key =
            sqlx::query("SELECT id, account_id FROM api_keys WHERE digest = $1 AND NOT revoked")
                .bind(digest(token))
                .fetch_optional(&app.pool)
                .await
                .map_err(internal)?
                .ok_or_else(|| {
                    app.metrics.record(Event::KeyRejected(KeyProblem::Invalid));
                    invalid_key()
                })?;
        Ok(Self {
            account: key.get("account_id"),
            key: key.get("id"),
        })
    }
}
