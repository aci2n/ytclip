use crate::{
    config::Config,
    cookies,
    failure::Failure,
    health,
    lookup::{Info, Lookups},
    media,
    metrics::Metrics,
    storage::{self, Clip},
    subprocess::{self, Download},
};
use sqlx::{postgres::PgRow, PgPool, Row};
use std::{convert::Infallible, path::Path, sync::Arc, time::Duration};
use tokio::sync::{watch, Notify};
use uuid::Uuid;

const INFO_FILE: &str = "info.json";

struct Job {
    id: Uuid,
    url: String,
    /// Seconds from the beginning of the video.
    start: f64,
    end: f64,
}

impl From<PgRow> for Job {
    fn from(row: PgRow) -> Self {
        Self {
            id: row.get("id"),
            url: row.get("url"),
            start: row.get::<i64, _>("start_ms") as f64 / 1000.0,
            end: row.get::<i64, _>("end_ms") as f64 / 1000.0,
        }
    }
}

/// Store the progress of a running job as it changes. This never returns
/// successfully: it fails when the job no longer exists.
async fn monitor(
    pool: &PgPool,
    id: Uuid,
    mut progress: watch::Receiver<Option<f64>>,
) -> Result<Infallible, Failure> {
    let mut interval = tokio::time::interval(Duration::from_secs(1));
    loop {
        interval.tick().await;
        let exists = if progress.has_changed().unwrap_or(false) {
            let progress = *progress.borrow_and_update();
            sqlx::query("UPDATE jobs SET progress = $2 WHERE id = $1 AND state = 'running'")
                .bind(id)
                .bind(progress)
                .execute(pool)
                .await?
                .rows_affected()
                > 0
        } else {
            sqlx::query_scalar("SELECT EXISTS (SELECT FROM jobs WHERE id = $1)")
                .bind(id)
                .fetch_one(pool)
                .await?
        };
        if !exists {
            return Err(Failure::new("The clip was cancelled"));
        }
    }
}

/// Everything yt-dlp needs to download one section of a video that was looked up.
fn arguments(job: &Job, limit: u64, authenticated: bool) -> Vec<String> {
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
        "--socket-timeout",
        "20",
        "--retries",
        "2",
        "--retry-sleep",
        "http:exp=1:8",
        "--color",
        "never",
        // Validate before downloading and report the video's duration.
        "--match-filters",
        &filter,
        "--print",
        "before_dl:CLIP_READY %(duration)s",
        "--no-simulate",
        // Quiet mode, implied by --print, would also hide FFmpeg's errors.
        "--no-quiet",
        "--no-progress",
        // YouTube throttles long plain requests. FFmpeg 8.1 and later can split them.
        "--downloader-args",
        "ffmpeg_i:-rw_timeout 20000000 -threads 2 -request_size 10M",
        "--downloader-args",
        &output_arguments,
        "--download-sections",
        &section,
        "-f",
        media::SELECTOR,
        // Prefer 1080p or less: larger sources waste bandwidth and hit the size
        // limit. Unlike a height filter, this treats vertical videos the same.
        "-S",
        "res:1080",
        "-o",
        "clip.%(ext)s",
        "--merge-output-format",
        "mkv",
    ];
    // The addresses are signed, so downloading needs no cookies.
    args.extend(["--load-info-json", INFO_FILE]);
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

/// Download the job's section and return the video's reported duration.
async fn download(
    job: &Job,
    dir: &Path,
    downloader: &str,
    limit: u64,
    info: &Info,
    progress: &watch::Sender<Option<f64>>,
) -> Result<String, Failure> {
    cookies::write_private(&dir.join(INFO_FILE), &info.json).await?;
    let args = arguments(job, limit, info.authenticated);
    let download = Download {
        seconds: job.end - job.start,
        progress,
    };
    let download = Some(download);
    let output =
        subprocess::run(downloader, &args, dir, limit, info.authenticated, download).await?;
    let reported = output
        .lines()
        .find_map(|line| line.strip_prefix("CLIP_READY "));
    reported.map(Into::into).ok_or_else(|| Failure {
        // Without this, yt-dlp could not tell whether the video is public.
        alert: !info.json.contains(r#""availability": ""#),
        ..Failure::new("The video must be public, not live, and contain the requested range")
    })
}

/// Download, trim and verify a clip.
async fn create(
    job: &Job,
    dir: &Path,
    downloader: &str,
    config: &Config,
    lookups: &Lookups,
    progress: &watch::Sender<Option<f64>>,
) -> Result<Clip, Failure> {
    let limit = config.clip_bytes;
    let seconds = job.end - job.start;
    let reported = match lookups.saved(&job.url).await {
        Some(info) => match download(job, dir, downloader, limit, &info, progress).await {
            Ok(reported) => reported,
            // The addresses may have stopped working, or a live stream ended.
            Err(failure) => {
                tracing::warn!(job_id = %job.id, detail = failure.detail, "retrying");
                tokio::fs::remove_dir_all(dir).await?;
                tokio::fs::create_dir(dir).await?;
                progress.send_replace(None);
                let info = lookups.fresh(&job.url, job.id).await?;
                download(job, dir, downloader, limit, &info, progress).await?
            }
        },
        None => {
            let info = lookups.fresh(&job.url, job.id).await?;
            download(job, dir, downloader, limit, &info, progress).await?
        }
    };
    let path = dir.join(media::SOURCE_FILE);
    check_size(&path, limit).await?;
    progress.send_replace(None);
    let path = media::trim(&path, seconds, limit).await?;
    check_size(&path, limit).await?;
    let probe = media::probe(&path, limit).await?;
    // YouTube reports whole seconds, so its last second can be incomplete.
    let at_end = reported
        .parse::<f64>()
        .is_ok_and(|reported| job.end > reported - 1.);
    media::verify(&probe, seconds, at_end)?;
    // A clip without a preview image is still useful.
    let thumbnail = media::thumbnail(&path, limit)
        .await
        .inspect_err(
            |error| tracing::warn!(job_id = %job.id, detail = error.detail, "no thumbnail"),
        )
        .ok();
    Ok(Clip { path, thumbnail })
}

/// Start the next job. Accounts take turns, and each one's jobs run in order.
async fn next_job(pool: &PgPool) -> Result<Option<Job>, sqlx::Error> {
    let row = sqlx::query(
        r#"
        WITH next AS (
            SELECT jobs.id, account_id
            FROM jobs
            JOIN accounts ON accounts.id = account_id
            WHERE state = 'queued'
            ORDER BY last_served_at, jobs.created_at
            LIMIT 1
            FOR UPDATE OF jobs SKIP LOCKED
        ), served AS (
            UPDATE accounts
            SET last_served_at = now()
            FROM next
            WHERE accounts.id = next.account_id
        )
        UPDATE jobs
        SET state = 'running'
        FROM next
        WHERE jobs.id = next.id
        RETURNING jobs.*
        "#,
    )
    .fetch_optional(pool)
    .await?;
    Ok(row.map(Job::from))
}

async fn process(
    pool: &PgPool,
    job: &Job,
    dir: &Path,
    downloader: &str,
    config: &Config,
    lookups: &Lookups,
) -> Result<i64, Failure> {
    tokio::fs::create_dir(dir).await?;
    let (progress, updates) = watch::channel(None);
    // Dropping the unfinished branch also kills its subprocesses.
    let clip = tokio::select! {
        clip = create(job, dir, downloader, config, lookups, &progress) => clip?,
        Err(failure) = monitor(pool, job.id, updates) => return Err(failure),
    };
    storage::publish(pool, job.id, &clip, config.storage_bytes).await
}

/// Run jobs until an error occurs. `submitted` wakes the worker for new ones.
pub async fn run(
    pool: PgPool,
    config: Arc<Config>,
    submitted: Arc<Notify>,
    lookups: Lookups,
    metrics: Arc<dyn Metrics>,
) {
    if let Err(e) = run_inner(
        pool,
        std::env::temp_dir().join("ytclip-jobs"),
        "yt-dlp".into(),
        config,
        submitted,
        lookups,
        metrics,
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
    submitted: Arc<Notify>,
    lookups: Lookups,
    metrics: Arc<dyn Metrics>,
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
            error = 'The server restarted while making this clip. Try again',
            failed_at = now()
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
    let mut check = tokio::time::interval(Duration::from_secs(10));
    let mut alive = tokio::time::interval(Duration::from_secs(3600));
    loop {
        while tasks.len() < config.active_downloads {
            let Some(job) = next_job(&pool).await? else {
                break;
            };
            let pool = pool.clone();
            let downloader = downloader.clone();
            let config = config.clone();
            let lookups = lookups.clone();
            let metrics = metrics.clone();
            let dir = base.join(job.id.to_string());
            tasks.spawn(async move {
                let started = std::time::Instant::now();
                let result = tokio::time::timeout(
                    config.job_timeout,
                    process(&pool, &job, &dir, &downloader, &config, &lookups),
                )
                .await
                .unwrap_or_else(|_| {
                    Err(Failure::alert("The clip took too long. Try a shorter range"))
                });
                let duration_ms = started.elapsed().as_millis() as u64;
                match result {
                    Ok(bytes) => {
                        tracing::info!(job_id = %job.id, duration_ms, bytes, "job completed");
                        health::report(&metrics, &config.hc_clips_url, None);
                    }
                    Err(Failure { message, detail, alert }) => {
                        let published = mark_failed(&pool, job.id, &message)
                            .await
                            .inspect_err(|error| {
                                tracing::warn!(job_id = %job.id, duration_ms, detail, %error, "job outcome unknown");
                            })?;
                        if let Some(bytes) = published {
                            tracing::info!(job_id = %job.id, duration_ms, bytes, "job completed");
                        } else {
                            tracing::warn!(job_id = %job.id, duration_ms, bytes = 0, detail, "job failed");
                            if alert {
                                health::report(&metrics, &config.hc_clips_url, Some(message));
                            }
                        }
                    }
                }
                let _ = tokio::fs::remove_dir_all(dir).await;
                Ok::<(), sqlx::Error>(())
            });
        }
        tokio::select! {
            () = submitted.notified() => {}
            Some(result) = tasks.join_next() => result??,
            // Stop if the connection that holds the lock is gone.
            _ = check.tick() => {
                sqlx::query("SELECT 1").execute(&mut *lock).await?;
            }
            _ = alive.tick() => health::report(&metrics, &config.hc_alive_url, None),
        }
    }
}

// A timed-out or disconnected COMMIT may already have replaced the job with a
// clip. Return its size so the completion log reports the actual outcome.
pub(crate) async fn mark_failed(
    pool: &PgPool,
    id: Uuid,
    error: &str,
) -> Result<Option<i64>, sqlx::Error> {
    let failed = sqlx::query(
        r#"
        UPDATE jobs
        SET state = 'failed',
            error = $2,
            failed_at = now()
        WHERE id = $1 AND state = 'running'
        "#,
    )
    .bind(id)
    .bind(error)
    .execute(pool)
    .await?
    .rows_affected();
    if failed > 0 {
        return Ok(None);
    }
    sqlx::query_scalar("SELECT bytes FROM clips WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

#[cfg(test)]
mod tests;
