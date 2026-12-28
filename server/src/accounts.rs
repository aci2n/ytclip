//! People who make clips. An account owns clips and quotas, and each of its
//! devices has its own API key.
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

/// Let an admin command add something to a new account, `NAME`, or to an
/// existing one, `--account UUID`. Returns its ID, its name and the other
/// arguments.
pub async fn from_args<'a>(
    connection: &mut PgConnection,
    args: &'a [String],
) -> Result<(Uuid, String, &'a [String]), Box<dyn std::error::Error>> {
    match args {
        [flag, id, rest @ ..] if flag == "--account" => {
            let id: Uuid = id.parse()?;
            let name = sqlx::query_scalar("SELECT name FROM accounts WHERE id = $1")
                .bind(id)
                .fetch_optional(connection)
                .await?
                .ok_or("account not found")?;
            Ok((id, name, rest))
        }
        // Without its flag, the ID of an account would name a new, empty one.
        [name, ..] if Uuid::parse_str(name).is_ok() => {
            Err("use --account UUID for an existing account".into())
        }
        [name, rest @ ..] if !name.trim().is_empty() && !name.starts_with("--") => {
            Ok((create(connection, name).await?, name.clone(), rest))
        }
        _ => Err("expected a NAME for a new account, or --account UUID".into()),
    }
}

pub async fn create(connection: &mut PgConnection, name: &str) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO accounts(id,name) VALUES ($1,$2)")
        .bind(id)
        .bind(name)
        .execute(connection)
        .await?;
    Ok(id)
}

/// Keep others from adding or revoking keys and invites of an account until the
/// transaction ends. Returns whether the account exists.
pub async fn lock(connection: &mut PgConnection, id: Uuid) -> Result<bool, sqlx::Error> {
    let row = sqlx::query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE")
        .bind(id)
        .fetch_optional(connection)
        .await?;
    Ok(row.is_some())
}

/// Revoke one key of an account, or all of them. Its unused invites go too: a
/// lost device could have made them. Clips and their links stay.
pub async fn revoke(pool: &PgPool, id: Uuid, key: Option<Uuid>) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    if !lock(&mut tx, id).await? {
        return Ok(false);
    }
    // Invites first. This waits for one being redeemed, whose key is then seen.
    sqlx::query("UPDATE invites SET revoked = true WHERE account_id = $1 AND key_id IS NULL")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE api_keys SET revoked = true WHERE account_id = $1 AND ($2::uuid IS NULL OR id = $2)",
    )
    .bind(id)
    .bind(key)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

pub async fn admin(pool: &PgPool, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    match args {
        [command, id] if command == "revoke" => {
            let id: Uuid = id.parse()?;
            if !revoke(pool, id, None).await? {
                return Err("account not found".into());
            }
            println!("Revoked all keys and unused invites of account {id}");
        }
        [command] if command == "list" => list(pool).await?,
        _ => return Err("usage: ytclip account list | account revoke UUID".into()),
    }
    Ok(())
}

async fn list(pool: &PgPool) -> Result<(), sqlx::Error> {
    let accounts = sqlx::query(
        r#"
        SELECT id, name,
               (SELECT count(*) FROM api_keys
                WHERE account_id = accounts.id AND NOT revoked) AS keys,
               COALESCE(submitted, 0) AS submitted,
               COALESCE(seconds, 0) AS seconds,
               COALESCE(stored, 0) AS stored,
               COALESCE(megabytes, 0) AS megabytes
        FROM accounts
        LEFT JOIN (
            SELECT account_id, count(*) AS submitted,
                   sum(duration_ms)::bigint / 1000 AS seconds
            FROM submissions
            WHERE created_at > now() - INTERVAL '24 hours'
            GROUP BY account_id
        ) recent ON recent.account_id = id
        LEFT JOIN (
            SELECT account_id, count(*) AS stored,
                   (sum(bytes) / 1000000)::float8 AS megabytes
            FROM clips
            GROUP BY account_id
        ) storage ON storage.account_id = id
        ORDER BY name, id
        "#,
    )
    .fetch_all(pool)
    .await?;
    println!(
        "{:36}  KEYS  CLIPS/24H  SECONDS/24H  STORED  STORED MB  NAME",
        "ID"
    );
    for account in accounts {
        println!(
            "{}  {:4}  {:9}  {:11}  {:6}  {:9.1}  {}",
            account.get::<Uuid, _>("id"),
            account.get::<i64, _>("keys"),
            account.get::<i64, _>("submitted"),
            account.get::<i64, _>("seconds"),
            account.get::<i64, _>("stored"),
            account.get::<f64, _>("megabytes"),
            account.get::<String, _>("name"),
        );
    }
    Ok(())
}
