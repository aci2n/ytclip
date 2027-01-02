use crate::{
    accounts,
    api::{error, internal, read_body, too_many, ApiResult, App},
    auth::{self, Caller},
    config,
    metrics::{Event, Invite, Limit},
};
use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{Html, IntoResponse},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

const DEVICE_LINKS_PER_HOUR: i64 = 5;

/// Let one more device use an account. Returns the invite's ID and its link.
pub async fn issue(
    connection: &mut PgConnection,
    account: Uuid,
    hours: i32,
    origin: &str,
) -> Result<(Uuid, String), sqlx::Error> {
    let id = Uuid::new_v4();
    let code = auth::generate_token();
    sqlx::query(
        r#"
        INSERT INTO invites (id, account_id, digest, expires_at)
        VALUES ($1, $2, $3, now() + make_interval(hours => $4))
        "#,
    )
    .bind(id)
    .bind(account)
    .bind(auth::digest(&code))
    .bind(hours)
    .execute(connection)
    .await?;
    Ok((id, format!("{origin}/invite#{code}")))
}

pub async fn admin(pool: &PgPool, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let usage = "usage: ytclip invite issue (NAME | --account UUID) [--expires-in DAYS] | invite list | invite revoke UUID";
    match args.first().map(String::as_str) {
        Some("issue") => {
            let origin = config::public_url(std::env::var("PUBLIC_URL").ok())?;
            let mut tx = pool.begin().await?;
            let (account, name, rest) = accounts::from_args(&mut tx, &args[1..]).await?;
            let days: i32 = match rest {
                [] => 7,
                [flag, days] if flag == "--expires-in" => days.parse()?,
                _ => return Err(usage.into()),
            };
            if !(1..=365).contains(&days) {
                return Err("invite validity must be between 1 and 365 days".into());
            }
            let (id, link) = issue(&mut tx, account, days * 24, &origin).await?;
            tx.commit().await?;
            println!(
                "Account: {account}\nID: {id}\nInvite for {name} (expires in {days} days):\n{link}"
            );
        }
        Some("list") if args.len() == 1 => {
            let rows = sqlx::query(
                r#"
                SELECT invites.id, account_id, name, expires_at,
                       CASE WHEN key_id IS NOT NULL THEN 'redeemed'
                            WHEN revoked THEN 'revoked'
                            WHEN expires_at <= now() THEN 'expired'
                            ELSE 'pending' END AS status
                FROM invites
                JOIN accounts ON accounts.id = account_id
                ORDER BY invites.created_at DESC, invites.id
                "#,
            )
            .fetch_all(pool)
            .await?;
            println!(
                "{:36}  {:8}  {:20}  {:36}  NAME",
                "ID", "STATUS", "EXPIRES (UTC)", "ACCOUNT ID"
            );
            for row in rows {
                println!(
                    "{}  {:8}  {}  {}  {}",
                    row.get::<Uuid, _>("id"),
                    row.get::<String, _>("status"),
                    row.get::<DateTime<Utc>, _>("expires_at")
                        .format("%Y-%m-%d %H:%M:%SZ"),
                    row.get::<Uuid, _>("account_id"),
                    row.get::<String, _>("name"),
                );
            }
        }
        Some("revoke") if args.len() == 2 => {
            let id: Uuid = args[1].parse()?;
            let result =
                sqlx::query("UPDATE invites SET revoked = true WHERE id = $1 AND key_id IS NULL")
                    .bind(id)
                    .execute(pool)
                    .await?;
            if result.rows_affected() == 0 {
                return Err(
                    "invite not found or already redeemed; use account revoke instead".into(),
                );
            }
            println!("Revoked invite {id}");
        }
        _ => return Err(usage.into()),
    }
    Ok(())
}

/// Give the caller a link that adds another of their devices to the account.
pub async fn add_device(State(app): State<App>, caller: Caller) -> ApiResult {
    let mut tx = app.pool.begin().await.map_err(internal)?;
    accounts::lock(&mut tx, caller.account)
        .await
        .map_err(internal)?;
    // A revoked device must not leave an invite behind.
    caller.recheck(&mut tx).await?;
    let recent: i64 = sqlx::query_scalar(
        r#"
        SELECT count(*)
        FROM invites
        WHERE account_id = $1 AND created_at > now() - INTERVAL '1 hour'
        "#,
    )
    .bind(caller.account)
    .fetch_one(&mut *tx)
    .await
    .map_err(internal)?;
    if recent >= DEVICE_LINKS_PER_HOUR {
        app.metrics.record(Event::Refused(Limit::DeviceLinks));
        return Ok(too_many(
            3600,
            "Too many device links. Try again in an hour",
        ));
    }
    let (_, url) = issue(&mut tx, caller.account, 1, &app.config.public_url)
        .await
        .map_err(internal)?;
    tx.commit().await.map_err(internal)?;
    app.metrics.record(Event::Invite(Invite::Created));
    Ok((StatusCode::CREATED, Json(json!({ "url": url }))).into_response())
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
        r#"
        SELECT id, account_id, revoked, key_id, expires_at
        FROM invites
        WHERE digest = $1
        FOR UPDATE
        "#,
    )
    .bind(auth::digest(&code))
    .fetch_optional(&mut *tx)
    .await
    .map_err(internal)?
    .ok_or_else(invalid)?;
    if let Some(key_id) = invite.get::<Option<Uuid>, _>("key_id") {
        let repeated: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM api_keys WHERE id = $1 AND digest = $2 AND NOT revoked)",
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
    let key_id = auth::issue(&mut tx, invite.get("account_id"), &key)
        .await
        .map_err(internal)?;
    sqlx::query("UPDATE invites SET key_id = $1 WHERE id = $2")
        .bind(key_id)
        .bind(invite.get::<Uuid, _>("id"))
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    tx.commit().await.map_err(internal)?;
    app.metrics.record(Event::Invite(Invite::Redeemed));
    Ok(created())
}

pub async fn page() -> impl IntoResponse {
    (
        [(
            "content-security-policy",
            concat!(
                "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; ",
                "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
            ),
        )],
        Html(include_str!("../templates/invite.html")),
    )
}

/// Serve the same screenshots used in the repository's user guide.
pub async fn screenshot(Path(name): Path<String>) -> impl IntoResponse {
    let image: &'static [u8] = match name.as_str() {
        "clipper.webp" => include_bytes!("../../doc/clipper.webp"),
        "clip.webp" => include_bytes!("../../doc/clip.webp"),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([("content-type", "image/webp")], image).into_response()
}
