use crate::{
    config::Config,
    cookies,
    failure::{Failure, Reason},
    health,
    lookup::{Info, Lookups},
    media,
    metrics::{Event, JobOutcome, Metrics, Reuse, Step},
    storage::{self, Clip},
    subprocess::{self, Download},
};
use sqlx::{postgres::PgRow, PgPool, Row};
use std::{
    convert::Infallible,
    future::Future,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{watch, Notify};
use uuid::Uuid;

const INFO_FILE: &str = "info.json";

struct Job {
    id: Uuid,
    url: String,
    /// Seconds from the beginning of the video.
    start: f64,
    end: f64,
    /// Seconds in the queue.
    waited: f64,
}

impl From<PgRow> for Job {
    fn from(row: PgRow) -> Self {
        Self {
            id: row.get("id"),
            url: row.get("url"),
            start: row.get::<i64, _>("start_ms") as f64 / 1000.0,
            end: row.get::<i64, _>("end_ms") as f64 / 1000.0,
            waited: row.get("waited"),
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
            return Err(Failure::new(Reason::Cancelled));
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
        return Err(Failure::new(Reason::TooLarge));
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
    reported.map(Into::into).ok_or_else(|| {
        // Without this, yt-dlp could not tell whether the video is public.
        let known = info.json.contains(r#""availability": ""#);
        Failure::new(if known {
            Reason::Unsuitable
        } else {
            Reason::UnknownAvailability
        })
    })
}

/// Report how long a step takes, unless it is dropped.
async fn timed<T>(metrics: &dyn Metrics, step: Step, work: impl Future<Output = T>) -> T {
    let started = Instant::now();
    let result = work.await;
    metrics.record(Event::StepEnded(step, started.elapsed()));
    result
}

/// Download, trim and verify a clip.
async fn create(
    job: &Job,
    dir: &Path,
    downloader: &str,
    config: &Config,
    lookups: &Lookups,
    progress: &watch::Sender<Option<f64>>,
    metrics: &dyn Metrics,
) -> Result<Clip, Failure> {
    let limit = config.clip_bytes;
    let seconds = job.end - job.start;
    let download = async |info: &Info| {
        let work = download(job, dir, downloader, limit, info, progress);
        timed(metrics, Step::Download, work).await
    };
    let saved = lookups.saved(&job.url).await;
    metrics.record(Event::LookupReuse(if saved.is_some() {
        Reuse::Hit
    } else {
        Reuse::Miss
    }));
    let reported = match saved {
        Some(info) => match download(&info).await {
            Ok(reported) => reported,
            // The addresses may have stopped working, or a live stream ended.
            Err(failure) => {
                tracing::warn!(job_id = %job.id, detail = failure.detail, "retrying");
                metrics.record(Event::JobRetried);
                tokio::fs::remove_dir_all(dir).await?;
                tokio::fs::create_dir(dir).await?;
                progress.send_replace(None);
                let info = lookups.fresh(&job.url, job.id).await?;
                download(&info).await?
            }
        },
        None => {
            let info = lookups.fresh(&job.url, job.id).await?;
            download(&info).await?
        }
    };
    let path = dir.join(media::SOURCE_FILE);
    check_size(&path, limit).await?;
    progress.send_replace(None);
    let path = timed(metrics, Step::Trim, media::trim(&path, seconds, limit)).await?;
    check_size(&path, limit).await?;
    let probe = timed(metrics, Step::Probe, media::probe(&path, limit)).await?;
    // YouTube reports whole seconds, so its last second can be incomplete.
    let at_end = reported
        .parse::<f64>()
        .is_ok_and(|reported| job.end > reported - 1.);
    media::verify(&probe, seconds, at_end)?;
    // A clip without a preview image is still useful.
    let thumbnail = timed(metrics, Step::Thumbnail, media::thumbnail(&path, limit))
        .await
        .inspect_err(|error| {
            tracing::warn!(job_id = %job.id, detail = error.detail, "no thumbnail");
            metrics.record(Event::ThumbnailMissing);
        })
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
        RETURNING jobs.*, extract(epoch FROM now() - jobs.created_at)::float8 AS waited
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
    metrics: &dyn Metrics,
) -> Result<i64, Failure> {
    tokio::fs::create_dir(dir).await?;
    let (progress, updates) = watch::channel(None);
    // Dropping the unfinished branch also kills its subprocesses.
    let clip = tokio::select! {
        clip = create(job, dir, downloader, config, lookups, &progress, metrics) => clip?,
        Err(failure) = monitor(pool, job.id, updates) => return Err(failure),
    };
    let publish = storage::publish(pool, job.id, &clip, config.storage_bytes, metrics);
    timed(metrics, Step::Publish, publish).await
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
    let interrupted = sqlx::query(
        r#"
        UPDATE jobs
        SET state = 'failed',
            error = $1,
            failed_at = now()
        WHERE state = 'running'
        "#,
    )
    .bind(Reason::Interrupted.message())
    .execute(&pool)
    .await?
    .rows_affected();
    metrics.record(Event::JobsFailed(Reason::Interrupted, interrupted));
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
                metrics.record(Event::JobStarted { waited: job.waited });
                let started = Instant::now();
                let result = tokio::time::timeout(
                    config.job_timeout,
                    process(&pool, &job, &dir, &downloader, &config, &lookups, &*metrics),
                )
                .await
                .unwrap_or_else(|_| {
                    Err(Failure::new(Reason::TooLong))
                });
                let duration = started.elapsed();
                let duration_ms = duration.as_millis() as u64;
                let completed = |bytes| {
                    tracing::info!(job_id = %job.id, duration_ms, bytes, "job completed");
                    metrics.record(Event::JobEnded(JobOutcome::Completed, duration));
                    metrics.record(Event::Published { bytes });
                };
                match result {
                    Ok(bytes) => {
                        completed(bytes);
                        health::report(&metrics, &config.hc_clips_url, None);
                    }
                    Err(Failure { reason, detail }) => {
                        let published = mark_failed(&pool, job.id, reason.message())
                            .await
                            .inspect_err(|error| {
                                tracing::warn!(job_id = %job.id, duration_ms, detail, %error, "job outcome unknown");
                            })?;
                        if let Some(bytes) = published {
                            completed(bytes);
                        } else {
                            tracing::warn!(job_id = %job.id, duration_ms, bytes = 0, detail, "job failed");
                            let outcome = if reason == Reason::Cancelled {
                                JobOutcome::Cancelled
                            } else {
                                metrics.record(Event::JobsFailed(reason, 1));
                                JobOutcome::Failed
                            };
                            metrics.record(Event::JobEnded(outcome, duration));
                            if reason.alert() {
                                let message = reason.message().into();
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
