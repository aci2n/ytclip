//! Stores finished clips and makes room for new ones.
use crate::{
    failure::{Failure, Reason},
    metrics::{Deletion, Event, Metrics},
};
use sqlx::{PgConnection, PgPool};
use std::path::PathBuf;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

/// Clips are stored in chunks of this size. Changing it breaks stored clips.
pub const CHUNK_BYTES: usize = 1024 * 1024;

pub struct Clip {
    pub path: PathBuf,
    pub thumbnail: Option<Vec<u8>>,
}

/// Replace a job with its finished clip, atomically.
pub async fn publish(
    pool: &PgPool,
    id: Uuid,
    clip: &Clip,
    limit: i64,
    metrics: &dyn Metrics,
) -> Result<i64, Failure> {
    let mut file = tokio::fs::File::open(&clip.path).await?;
    let size = file.metadata().await?.len() as i64;
    let mut tx = pool.begin().await?;
    let published = sqlx::query(
        r#"
        WITH job AS (DELETE FROM jobs WHERE id = $1 RETURNING *)
        INSERT INTO clips (id, account_id, url, start_ms, end_ms, title, created_at,
                           bytes, thumbnail)
        SELECT id, account_id, url, start_ms, end_ms, title, created_at, $2, $3
        FROM job
        "#,
    )
    .bind(id)
    .bind(size)
    .bind(&clip.thumbnail)
    .execute(&mut *tx)
    .await?;
    if published.rows_affected() == 0 {
        return Err(Failure::new(Reason::Cancelled));
    }
    for n in 0.. {
        let mut chunk = Vec::with_capacity(CHUNK_BYTES);
        (&mut file)
            .take(CHUNK_BYTES as u64)
            .read_to_end(&mut chunk)
            .await?;
        if chunk.is_empty() {
            break;
        }
        sqlx::query("INSERT INTO clip_chunks (clip_id, n, content) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(n)
            .bind(chunk)
            .execute(&mut *tx)
            .await?;
    }
    let deleted = make_room(&mut tx, limit).await?;
    // Only possible when the clip exceeds its account's equal share.
    let kept: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM clips WHERE id = $1)")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    if !kept {
        return Err(Failure::new(Reason::StorageFull));
    }
    tx.commit().await?;
    if deleted > 0 {
        metrics.record(Event::Deleted(Deletion::ClipForRoom, deleted));
        tracing::info!(deleted, "deleted clips to make room");
        // Lets the next clip reuse the space. Autovacuum can fall behind, and the
        // table then grows well beyond the limit.
        if let Err(error) = sqlx::query("VACUUM clip_chunks").execute(pool).await {
            tracing::warn!(%error, "deleted clips still take up space");
        }
    }
    Ok(size)
}

/// Delete clips until the rest fit in `limit` bytes.
///
/// Accounts whose clips were all created and last viewed over 90 days ago go
/// first, then those that store the most. Each account keeps its most recently
/// viewed clips. An account in use never loses clips that fit in an equal share
/// of the storage.
pub async fn make_room(tx: &mut PgConnection, limit: i64) -> Result<u64, sqlx::Error> {
    // Clips published at the same time must see each other.
    sqlx::query("SELECT pg_advisory_xact_lock(789633)")
        .execute(&mut *tx)
        .await?;
    let deleted = sqlx::query(
        r#"
        WITH per_account AS (
            SELECT id, bytes,
                   max(last_viewed_at) OVER (PARTITION BY account_id)
                       < now() - INTERVAL '90 days' AS inactive,
                   -- What the account needs to keep this clip and those viewed later.
                   sum(bytes) OVER (
                       PARTITION BY account_id ORDER BY last_viewed_at DESC, id
                   ) AS account_total
            FROM clips
        ), ranked AS (
            SELECT id, sum(bytes) OVER (ORDER BY inactive, account_total, id) AS total
            FROM per_account
        )
        DELETE FROM clips
        USING ranked
        WHERE clips.id = ranked.id AND total > $1
        "#,
    )
    .bind(limit)
    .execute(tx)
    .await?;
    Ok(deleted.rows_affected())
}
