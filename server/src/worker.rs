use crate::{
    config::Config,
    failure::Failure,
    media::{self, Format},
    subprocess::{self, Download, Status},
};
use sqlx::{postgres::PgRow, PgPool, Row};
use std::{
    convert::Infallible,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{io::AsyncReadExt, sync::watch};
use uuid::Uuid;
/// Clips are stored in chunks of this size. Changing it breaks stored clips.
pub const CHUNK_BYTES: usize = 1024 * 1024;

struct Job {
    id: Uuid,
    url: String,
    /// Seconds from the beginning of the video.
    start: f64,
    end: f64,
    format: &'static Format,
}

impl From<PgRow> for Job {
    fn from(row: PgRow) -> Self {
        Self {
            id: row.get("id"),
            url: row.get("url"),
            start: row.get::<i64, _>("start_ms") as f64 / 1000.0,
            end: row.get::<i64, _>("end_ms") as f64 / 1000.0,
            format: Format::of(&row),
        }
    }
}

/// Store the status of a running job as it changes. This never returns
/// successfully: it fails when the job no longer exists.
async fn monitor(
    pool: &PgPool,
    id: Uuid,
    mut status: watch::Receiver<Status>,
) -> Result<Infallible, Failure> {
    let mut interval = tokio::time::interval(Duration::from_secs(1));
    loop {
        interval.tick().await;
        let exists = if status.has_changed().unwrap_or(false) {
            let Status { phase, progress } = *status.borrow_and_update();
            sqlx::query("UPDATE jobs SET phase=$2, progress=$3 WHERE id=$1 AND state='running'")
                .bind(id)
                .bind(phase)
                .bind(progress)
                .execute(pool)
                .await?
                .rows_affected()
                > 0
        } else {
            sqlx::query_scalar("SELECT EXISTS (SELECT FROM jobs WHERE id=$1)")
                .bind(id)
                .fetch_one(pool)
                .await?
        };
        if !exists {
            return Err(Failure::new("The clip was cancelled"));
        }
    }
}

/// Everything yt-dlp needs to download one section.
fn arguments(job: &Job, limit: u64, authenticated: bool, split_requests: bool) -> Vec<String> {
    // YouTube reports whole seconds.
    let mut filter = format!("duration >= {} & !is_live", job.end.floor());
    if authenticated {
        // Never publish videos accessible only through the shared account.
        filter.push_str(" & availability = public");
    }
    let section = format!("*{}-{}", job.start, job.end);
    // FFmpeg can stop slightly beyond -fs. Keep its emergency cap above the
    // actual accepted size so truncated output cannot pass validation.
    let output_arguments = format!(
        "ffmpeg_o:-progress pipe:2 -nostats -stats_period 1 -nostdin -threads 2 -fs {}",
        limit + 1_000_000
    );
    let mut args = vec![
        "--ignore-config",
        "--no-cache-dir",
        "--no-playlist",
        "--no-remote-components",
        "--js-runtimes",
        "node",
        "--socket-timeout",
        "20",
        "--retries",
        "2",
        "--extractor-retries",
        "2",
        "--retry-sleep",
        "http:exp=1:8",
        "--retry-sleep",
        "extractor:exp=1:8",
        "--sleep-requests",
        "1",
        "--color",
        "never",
        // Validate before downloading and announce entry into the download phase.
        "--match-filters",
        &filter,
        "--print",
        "before_dl:CLIP_READY %(duration)s",
        "--no-simulate",
        // Quiet mode, implied by --print, would also hide FFmpeg's errors.
        "--no-quiet",
        "--no-progress",
        "--downloader-args",
        if split_requests {
            "ffmpeg_i:-rw_timeout 20000000 -threads 2 -request_size 10M"
        } else {
            "ffmpeg_i:-rw_timeout 20000000 -threads 2"
        },
        "--downloader-args",
        &output_arguments,
        "--download-sections",
        &section,
        "-f",
        job.format.selector,
        // Prefer 1080p or less: larger sources waste bandwidth and hit the size
        // limit. Unlike a height filter, this treats vertical videos the same.
        "-S",
        "res:1080",
        "-o",
        "clip.%(ext)s",
    ];
    args.extend(job.format.conversion);
    if authenticated {
        args.extend(["--cookies", "cookies.txt"]);
    }
    args.push(&job.url);
    args.into_iter().map(Into::into).collect()
}

async fn check_size(path: &Path, limit: u64) -> Result<(), Failure> {
    let size = tokio::fs::metadata(path).await?.len();
    if size == 0 {
        return Err(Failure::internal("empty media file"));
    }
    if size > limit {
        return Err(Failure::new(
            "The clip is too large. Choose a shorter range",
        ));
    }
    Ok(())
}

struct Clip {
    path: PathBuf,
    thumbnail: Option<Vec<u8>>,
}

/// Download, trim and verify a clip.
async fn create(
    job: &Job,
    dir: &Path,
    downloader: &str,
    config: &Config,
    status: &watch::Sender<Status>,
) -> Result<Clip, Failure> {
    let limit = config.clip_bytes;
    let seconds = job.end - job.start;
    let session = match &config.youtube_cookies {
        Some(path) => crate::cookies::prepare(path, dir)
            .await
            .map_err(Failure::internal)?,
        None => None,
    };
    let authenticated = session.is_some();
    let split_requests = media::supports_request_size().await;
    let args = arguments(job, limit, authenticated, split_requests);
    let download = Download {
        seconds,
        authenticated,
        status,
    };
    let output = subprocess::run(downloader, &args, dir, limit, Some(download)).await;
    // yt-dlp also refreshes cookies when a download fails.
    if let Some(session) = &session {
        if let Err(error) = session.save(dir).await {
            tracing::warn!(job_id = %job.id, %error, "YouTube session not updated");
        }
    }
    let output = output?;
    let Some(reported) = output
        .lines()
        .find_map(|line| line.strip_prefix("CLIP_READY "))
    else {
        return Err(Failure::new(
            "The video must be public, not live, and contain the requested range",
        ));
    };
    let path = dir.join(job.format.source_file);
    check_size(&path, limit).await?;
    status.send_replace(Status::phase("verifying"));
    let path = media::trim(&path, job.format, seconds, limit).await?;
    check_size(&path, limit).await?;
    let probe = media::probe(&path, limit).await?;
    // YouTube reports whole seconds, so its last second can be incomplete.
    let at_end = reported
        .parse::<f64>()
        .is_ok_and(|reported| job.end > reported - 1.);
    media::verify(&probe, job.format, seconds, at_end)?;
    let thumbnail = if job.format.is_audio() {
        None
    } else {
        // A clip without a preview image is still useful.
        media::thumbnail(&path, limit)
            .await
            .inspect_err(
                |error| tracing::warn!(job_id = %job.id, detail = error.detail, "no thumbnail"),
            )
            .ok()
    };
    Ok(Clip { path, thumbnail })
}

/// Publish the clip and its completed state atomically.
async fn publish(pool: &PgPool, id: Uuid, clip: &Clip, days: i32) -> Result<(), Failure> {
    sqlx::query("UPDATE jobs SET phase='storing' WHERE id=$1")
        .bind(id)
        .execute(pool)
        .await?;
    let mut file = tokio::fs::File::open(&clip.path).await?;
    let mut size = 0;
    let mut tx = pool.begin().await?;
    for n in 0.. {
        let mut chunk = Vec::with_capacity(CHUNK_BYTES);
        (&mut file)
            .take(CHUNK_BYTES as u64)
            .read_to_end(&mut chunk)
            .await?;
        if chunk.is_empty() {
            break;
        }
        size += chunk.len() as i64;
        sqlx::query("INSERT INTO clip_chunks(job_id,n,content) VALUES ($1,$2,$3)")
            .bind(id)
            .bind(n)
            .bind(chunk)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        r#"
        UPDATE jobs
        SET state = 'completed',
            phase = 'completed',
            progress = 100,
            clip_bytes = $2,
            thumbnail = $3,
            finished_at = now(),
            expires_at = now() + make_interval(days => $4)
        WHERE id = $1
        "#,
    )
    .bind(id)
    .bind(size)
    .bind(&clip.thumbnail)
    .bind(days)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn process(
    pool: &PgPool,
    job: &Job,
    dir: &Path,
    downloader: &str,
    config: &Config,
) -> Result<(), Failure> {
    tokio::fs::create_dir(dir).await?;
    let (status, updates) = watch::channel(Status::phase("extracting"));
    // Dropping the unfinished branch also kills its subprocesses.
    let clip = tokio::select! {
        clip = create(job, dir, downloader, config, &status) => clip?,
        Err(failure) = monitor(pool, job.id, updates) => return Err(failure),
    };
    publish(pool, job.id, &clip, config.clip_days).await
}

pub async fn run(pool: PgPool, config: Arc<Config>) {
    if let Err(e) = run_inner(
        pool,
        std::env::temp_dir().join("ytclip-jobs"),
        "yt-dlp".into(),
        config,
    )
    .await
    {
        tracing::error!(error = %e, "worker stopped");
    }
}

async fn run_inner(
    pool: PgPool,
    base: std::path::PathBuf,
    downloader: String,
    config: Arc<Config>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut lock = pool.acquire().await?;
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(789631)")
        .fetch_one(&mut *lock)
        .await?;
    if !acquired {
        return Err("another server worker is active".into());
    }
    sqlx::query(
        r#"
        UPDATE jobs
        SET state = 'failed',
            phase = 'failed',
            error = 'server restarted during processing',
            finished_at = now(),
            expires_at = now()+INTERVAL '7 days'
        WHERE state = 'running'
        "#,
    )
    .execute(&pool)
    .await?;
    if base.exists() {
        tokio::fs::remove_dir_all(&base).await?;
    }
    tokio::fs::create_dir_all(&base).await?;
    let mut tasks = tokio::task::JoinSet::new();
    let mut gc = tokio::time::interval(Duration::from_secs(3600));
    loop {
        tokio::select! {
            _ = gc.tick() => {
                sqlx::query("DELETE FROM jobs WHERE expires_at<=now()")
                    .execute(&pool)
                    .await?;
                sqlx::query("DELETE FROM submissions WHERE created_at<now()-interval '24 hours'")
                    .execute(&pool)
                    .await?;
            }
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
        sqlx::query("SELECT 1").execute(&mut *lock).await?;
        while let Some(result) = tasks.try_join_next() {
            result??;
        }
        if tasks.len() >= config.active_downloads {
            continue;
        }
        let row = sqlx::query(
            r#"
            UPDATE jobs
            SET state = 'running', phase = 'extracting'
            WHERE id = (
                SELECT id
                FROM jobs
                WHERE state = 'queued'
                ORDER BY created_at
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            )
            RETURNING *
            "#,
        )
        .fetch_optional(&pool)
        .await?;
        if let Some(row) = row {
            let pool = pool.clone();
            let downloader = downloader.clone();
            let config = config.clone();
            let job = Job::from(row);
            let dir = base.join(job.id.to_string());
            tasks.spawn(async move {
                let result = tokio::time::timeout(
                    config.job_timeout,
                    process(&pool, &job, &dir, &downloader, &config),
                )
                .await
                .unwrap_or_else(|_| {
                    Err(Failure::new("The clip took too long. Try a shorter range"))
                });
                if let Err(Failure { message, detail }) = result {
                    tracing::warn!(job_id = %job.id, detail, "job failed");
                    mark_failed(&pool, job.id, &message).await?;
                }
                let _ = tokio::fs::remove_dir_all(dir).await;
                Ok::<(), sqlx::Error>(())
            });
        }
    }
}

// A timed-out or disconnected COMMIT may already have completed the job.
// The conditional update preserves a successfully published result.
pub(crate) async fn mark_failed(pool: &PgPool, id: Uuid, error: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        r#"
        UPDATE jobs
        SET state = 'failed',
            phase = 'failed',
            error = $2,
            finished_at = now(),
            expires_at = now() + INTERVAL '7 days'
        WHERE id = $1 AND state = 'running'
        "#,
    )
    .bind(id)
    .bind(error)
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
