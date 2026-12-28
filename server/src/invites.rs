use crate::{
    api::{error, internal, read_body, ApiResult, App},
    auth,
};
use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{Html, IntoResponse},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

pub async fn issue(pool: &PgPool, name: &str, days: i32) -> Result<(Uuid, String), sqlx::Error> {
    let id = Uuid::new_v4();
    let code = auth::generate_token();
    sqlx::query(
        "INSERT INTO invites(id,name,digest,expires_at)
         VALUES ($1,$2,$3,now() + make_interval(days => $4))",
    )
    .bind(id)
    .bind(name)
    .bind(auth::digest(&code))
    .bind(days)
    .execute(pool)
    .await?;
    Ok((id, code))
}

fn invite_origin(value: &str) -> Result<String, Box<dyn std::error::Error>> {
    let url = url::Url::parse(value)?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let origin = url.origin().ascii_serialization();
    if (url.scheme() != "https" && !(url.scheme() == "http" && loopback))
        || url.as_str() != format!("{origin}/")
    {
        return Err("PUBLIC_URL must be an HTTPS origin or loopback HTTP origin".into());
    }
    Ok(origin)
}

pub async fn admin(pool: &PgPool, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    match args.first().map(String::as_str) {
        Some("issue") => {
            let name = args
                .get(1)
                .filter(|name| !name.trim().is_empty())
                .ok_or("invite issue requires a name")?;
            let days: i32 = match &args[2..] {
                [] => 7,
                [flag, days] if flag == "--expires-in" => days.parse()?,
                _ => return Err("usage: ytclip invite issue NAME [--expires-in DAYS]".into()),
            };
            if !(1..=365).contains(&days) {
                return Err("invite validity must be between 1 and 365 days".into());
            }
            let public_url = std::env::var("PUBLIC_URL").map_err(|_| {
                "Set PUBLIC_URL to the public server origin before issuing invites"
            })?;
            let origin = invite_origin(&public_url)?;
            let (id, code) = issue(pool, name, days).await?;
            println!("ID: {id}\nInvite for {name} (expires in {days} days):\n{origin}/invite#{code}");
        }
        Some("list") if args.len() == 1 => {
            let rows = sqlx::query(
                r#"
                SELECT id, name, expires_at, key_id,
                       CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed'
                            WHEN revoked THEN 'revoked'
                            WHEN expires_at <= now() THEN 'expired'
                            ELSE 'pending' END AS status
                FROM invites ORDER BY created_at DESC, id
                "#,
            )
            .fetch_all(pool)
            .await?;
            println!(
                "{:36}  {:8}  {:20}  {:36}  NAME",
                "ID", "STATUS", "EXPIRES (UTC)", "KEY ID"
            );
            for row in rows {
                let key = row.get::<Option<Uuid>, _>("key_id")
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| "-".into());
                println!(
                    "{}  {:8}  {}  {:36}  {}",
                    row.get::<Uuid, _>("id"),
                    row.get::<String, _>("status"),
                    row.get::<DateTime<Utc>, _>("expires_at").format("%Y-%m-%d %H:%M:%SZ"),
                    key,
                    row.get::<String, _>("name"),
                );
            }
        }
        Some("revoke") if args.len() == 2 => {
            let id: Uuid = args[1].parse()?;
            let result = sqlx::query("UPDATE invites SET revoked=true WHERE id=$1 AND redeemed_at IS NULL")
                .bind(id)
                .execute(pool)
                .await?;
            if result.rows_affected() == 0 {
                return Err("invite not found or already redeemed; use key revoke for issued keys".into());
            }
            println!("Revoked invite {id}");
        }
        _ => return Err("usage: ytclip invite issue NAME [--expires-in DAYS] | invite list | invite revoke UUID".into()),
    }
    Ok(())
}

#[derive(Deserialize)]
struct Redemption {
    code: String,
    key: String,
}

/// Register the key that the client generated and already saved. If it misses
/// the response, it can repeat the request with the same key.
pub async fn redeem(State(app): State<App>, request: Request) -> ApiResult {
    let Redemption { code, key } = read_body(request).await?;
    let invalid = || error(StatusCode::NOT_FOUND, "Invalid invite link");
    if !auth::valid_token(&code) {
        return Err(invalid());
    }
    if !auth::valid_token(&key) {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid API key format"));
    }
    let created = || (StatusCode::CREATED, Json(json!({}))).into_response();
    let mut tx = app.pool.begin().await.map_err(internal)?;
    let invite = sqlx::query(
        "SELECT id, name, revoked, key_id, expires_at FROM invites WHERE digest=$1 FOR UPDATE",
    )
    .bind(auth::digest(&code))
    .fetch_optional(&mut *tx)
    .await
    .map_err(internal)?
    .ok_or_else(invalid)?;
    if let Some(key_id) = invite.get::<Option<Uuid>, _>("key_id") {
        let repeated: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM api_keys WHERE id=$1 AND digest=$2 AND NOT revoked)",
        )
        .bind(key_id)
        .bind(auth::digest(&key))
        .fetch_one(&mut *tx)
        .await
        .map_err(internal)?;
        if repeated {
            return Ok(created());
        }
        return Err(error(StatusCode::GONE, "This invite has already been used"));
    }
    if invite.get::<bool, _>("revoked") {
        return Err(error(StatusCode::GONE, "This invite has been revoked"));
    }
    if invite.get::<DateTime<Utc>, _>("expires_at") <= Utc::now() {
        return Err(error(StatusCode::GONE, "This invite has expired"));
    }
    let name: String = invite.get("name");
    let key_id = auth::issue(&mut tx, &name, &key).await.map_err(internal)?;
    sqlx::query("UPDATE invites SET redeemed_at=now(), key_id=$1 WHERE id=$2")
        .bind(key_id)
        .bind(invite.get::<Uuid, _>("id"))
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    tx.commit().await.map_err(internal)?;
    Ok(created())
}

pub async fn page() -> impl IntoResponse {
    (
        [(
            "content-security-policy",
            concat!(
                "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; ",
                "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
            ),
        )],
        Html(include_str!("../templates/invite.html")),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invitation_urls_require_a_secure_origin() {
        for origin in [
            "https://clips.example",
            "http://localhost:8080",
            "http://127.0.0.1:8080",
            "http://[::1]:8080",
        ] {
            assert_eq!(invite_origin(origin).unwrap(), origin);
        }
        for invalid in [
            "http://clips.example",
            "https://user:pass@clips.example",
            "https://clips.example/path",
            "https://clips.example/?query=1",
            "https://clips.example/#fragment",
        ] {
            assert!(invite_origin(invalid).is_err());
        }
    }
}
