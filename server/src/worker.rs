use sqlx::{PgPool, Row};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};
use uuid::Uuid;
async fn phase(pool: &PgPool, id: Uuid, value: &str) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE jobs SET phase=$2 WHERE id=$1")
        .bind(id)
        .bind(value)
        .execute(pool)
        .await?;
    Ok(())
}

async fn command(
    program: &str,
    args: &[String],
    dir: &Path,
    pool: &PgPool,
    id: Uuid,
    limit: u64,
    duration: Option<f64>,
) -> Result<String, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(dir)
        .kill_on_drop(true)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id().unwrap();
    struct Group(u32);
    impl Drop for Group {
        fn drop(&mut self) {
            unsafe {
                libc::kill(-(self.0 as i32), libc::SIGKILL);
            }
        }
    }
    let _group = Group(pid);
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut stderr = BufReader::new(child.stderr.take().unwrap()).lines();
    let mut stderr_open = true;
    let mut diagnostics = VecDeque::new();
    let authenticated = args.iter().any(|arg| arg == "--cookies");
    let mut output = String::new();
    let mut watchdog = tokio::time::interval(Duration::from_secs(1));
    let mut open = true;
    let mut downloading = false;
    loop {
        tokio::select! {
            line = lines.next_line(), if open => {
                match line.map_err(|e| e.to_string())? {
                    Some(line) => {
                        if output.len() + line.len() > 1024 * 1024 {
                            return Err("downloader output too large".into());
                        }
                        if duration.is_some() && line.starts_with("CLIP_READY ") {
                            phase(pool, id, "downloading").await.map_err(|e| e.to_string())?;
                            downloading = true;
                        }
                        if let Some(raw) = line.strip_prefix("PROGRESS ") {
                            if let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) {
                                let percent = value["_percent_str"]
                                    .as_str()
                                    .and_then(|s| s.trim().trim_end_matches('%').parse::<f64>().ok());
                                sqlx::query("UPDATE jobs SET progress=$2 WHERE id=$1")
                                    .bind(id)
                                    .bind(percent)
                                    .execute(pool)
                                    .await
                                    .map_err(|e| e.to_string())?;
                            }
                        } else {
                            output.push_str(&line);
                            output.push('\n');
                        }
                    }
                    None => open = false,
                }
            }
            line = stderr.next_line(), if stderr_open => {
                match line.map_err(|e| e.to_string())? {
                    Some(line) => {
                        if let Some(percent) = duration.and_then(|seconds| ffmpeg_progress(&line, seconds)) {
                            sqlx::query("UPDATE jobs SET progress=$2 WHERE id=$1")
                                .bind(id)
                                .bind(percent)
                                .execute(pool)
                                .await
                                .map_err(|e| e.to_string())?;
                        } else {
                            if authenticated {
                                // yt-dlp can include cookie contents in diagnostic errors.
                                // Log only known error categories for authenticated runs.
                                if let Some(message) = authenticated_diagnostic(&line) {
                                    remember_diagnostic(&mut diagnostics, message);
                                }
                            } else {
                                remember_diagnostic(&mut diagnostics, &line);
                            }
                        }
                    }
                    None => stderr_open = false,
                }
            }
            status = child.wait(), if !open && !stderr_open => {
                let status = status.map_err(|e| e.to_string())?;
                if !status.success() {
                    tracing::warn!(job_id = %id, program, %status, authenticated, stderr = ?diagnostics, "media subprocess failed");
                    let stage = match (duration.is_some(), downloading) {
                        (true, true) => "Clip download: ",
                        (true, false) => "Source extraction: ",
                        _ => "",
                    };
                    return Err(format!("{stage}{program} failed ({status})"));
                }
                break;
            }
            _ = watchdog.tick() => {
                let mut total = 0;
                let mut entries = tokio::fs::read_dir(dir)
                    .await
                    .map_err(|e| e.to_string())?;
                while let Some(entry) = entries.next_entry().await.map_err(|e| e.to_string())? {
                    total += entry.metadata().await.map_err(|e| e.to_string())?.len();
                }
                if total > limit.saturating_mul(4) {
                    return Err("temporary storage limit exceeded".into());
                }
            }
        }
    }
    Ok(output)
}

// Keep a small diagnostic tail for operator logs. Ignore FFmpeg progress records
// and redact URL tokens, which can contain signed media URLs or credentials.
fn remember_diagnostic(tail: &mut VecDeque<String>, line: &str) {
    if line.is_empty()
        || line.split_once('=').is_some_and(|(key, _)| {
            !key.is_empty()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        })
    {
        return;
    }
    let redacted = line
        .split_whitespace()
        .map(|word| if word.contains("://") { "[URL]" } else { word })
        .collect::<Vec<_>>()
        .join(" ");
    if tail.len() == 16 {
        tail.pop_front();
    }
    tail.push_back(redacted.chars().take(512).collect());
}

fn authenticated_diagnostic(line: &str) -> Option<&'static str> {
    let line = line.to_ascii_lowercase();
    if line.contains("sign in to confirm") || line.contains("cookies are no longer valid") {
        Some("YouTube session rejected or expired")
    } else if line.contains("requested format is not available") {
        Some("requested format is not available")
    } else if line.contains("http error 403") || line.contains("403 forbidden") {
        Some("HTTP 403 Forbidden")
    } else if line.contains("http error 429") {
        Some("HTTP 429 Too Many Requests")
    } else if line.contains("timed out") {
        Some("network or media operation timed out")
    } else if line.starts_with("error:") {
        Some("yt-dlp error (details omitted for authenticated job)")
    } else {
        None
    }
}

// FFmpeg's machine-readable progress reports output time in microseconds.
fn ffmpeg_progress(line: &str, seconds: f64) -> Option<f64> {
    let micros = line.strip_prefix("out_time_us=")?.parse::<i64>().ok()?;
    Some((micros as f64 / 1_000_000.0 / seconds * 100.0).clamp(0.0, 99.0))
}

async fn process(
    pool: &PgPool,
    row: &sqlx::postgres::PgRow,
    dir: &Path,
    downloader: &str,
) -> Result<(), String> {
    let id: Uuid = row.get("id");
    let url: String = row.get("url");
    let limit = super::number("MAX_CLIP_BYTES", 100_000_000);
    let start = row.get::<i64, _>("start_ms") as f64 / 1000.0;
    let end = row.get::<i64, _>("end_ms") as f64 / 1000.0;
    let duration = end - start;
    let audio = row.get::<String, _>("mode") == "audio";
    let ext = if audio { "opus" } else { "webm" };
    phase(pool, id, "extracting")
        .await
        .map_err(|e| e.to_string())?;
    let cookies = std::env::var_os("YOUTUBE_COOKIES_FILE").map(PathBuf::from);
    // Without a persistent directory, refreshed cookies last until a restart.
    let session = std::env::var_os("YOUTUBE_SESSION_DIR")
        .map_or_else(|| dir.with_file_name("session"), PathBuf::from);
    let authenticated = match &cookies {
        Some(path) => crate::cookies::prepare(path, dir, &session).await?,
        None => false,
    };
    let mut filter = format!("duration >= {end} & !is_live");
    if authenticated {
        // Never publish videos accessible only through the shared account.
        filter.push_str(" & availability = public");
    }
    let mut args = vec![
        "--ignore-config".into(),
        "--no-cache-dir".into(),
        "--no-playlist".into(),
        "--no-remote-components".into(),
        "--js-runtimes".into(),
        "node".into(),
        "--socket-timeout".into(),
        "20".into(),
        "--retries".into(),
        "2".into(),
        "--extractor-retries".into(),
        "2".into(),
        "--retry-sleep".into(),
        "http:exp=1:8".into(),
        "--retry-sleep".into(),
        "extractor:exp=1:8".into(),
        "--sleep-requests".into(),
        "1".into(),
        "--color".into(),
        "never".into(),
        // Validate before downloading and announce entry into the download phase.
        "--match-filters".into(),
        filter,
        "--print".into(),
        "before_dl:CLIP_READY %(duration)s".into(),
        "--no-simulate".into(),
        "--no-quiet".into(),
        "--newline".into(),
        "--progress".into(),
        "--progress-delta".into(),
        "1".into(),
        "--progress-template".into(),
        "download:PROGRESS %(progress)j".into(),
        "--downloader-args".into(),
        "ffmpeg_i:-rw_timeout 20000000 -threads 2".into(),
        "--downloader-args".into(),
        // FFmpeg can stop slightly beyond -fs. Keep its emergency cap above
        // the actual accepted size so truncated output cannot pass validation.
        format!(
            "ffmpeg_o:-progress pipe:2 -nostats -stats_period 1 -nostdin -threads 2 -fs {}",
            limit + 1_000_000
        ),
        "--download-sections".into(),
        format!("*{start}-{end}"),
        "-f".into(),
        if audio {
            "bestaudio[acodec=opus]"
        } else {
            "bestvideo[vcodec^=vp9]+bestaudio[acodec=opus]/best[vcodec^=vp9][acodec=opus]"
        }
        .into(),
        "-o".into(),
        "clip.%(ext)s".into(),
    ];
    if audio {
        args.extend(["-x".into(), "--audio-format".into(), "opus".into()]);
    } else {
        args.extend(["--merge-output-format".into(), "webm".into()]);
    }
    if row.get::<bool, _>("precise") {
        args.push("--force-keyframes-at-cuts".into());
    }
    if authenticated {
        args.extend(["--cookies".into(), "cookies.txt".into()]);
    }
    args.push(url);
    let output = command(downloader, &args, dir, pool, id, limit, Some(duration)).await;
    // yt-dlp also refreshes cookies when a download fails.
    if let (true, Some(path)) = (authenticated, &cookies) {
        if let Err(error) = crate::cookies::keep(path, dir, &session).await {
            tracing::warn!(job_id = %id, %error, "YouTube session not updated");
        }
    }
    let output = output?;
    if !output.lines().any(|line| line.starts_with("CLIP_READY ")) {
        return Err(if authenticated {
            "source must be public, finite and contain requested range"
        } else {
            "source must be finite and contain requested range"
        }
        .into());
    }
    let path = dir.join(format!("clip.{ext}"));
    let size = tokio::fs::metadata(&path)
        .await
        .map_err(|e| e.to_string())?
        .len();
    if size == 0 || size > limit {
        return Err("clip exceeds size limit or is empty".into());
    }
    phase(pool, id, "verifying")
        .await
        .map_err(|e| e.to_string())?;
    let probe = command(
        "ffprobe",
        &[
            "-v".into(),
            "error".into(),
            "-show_format".into(),
            "-show_streams".into(),
            "-of".into(),
            "json".into(),
            path.to_string_lossy().into_owned(),
        ],
        dir,
        pool,
        id,
        limit,
        None,
    )
    .await
    .map_err(|error| format!("Clip verification: {error}"))?;
    verify(&probe, audio, duration, row.get("precise"))?;
    phase(pool, id, "storing")
        .await
        .map_err(|e| e.to_string())?;
    let bytes = tokio::fs::read(path).await.map_err(|e| e.to_string())?;
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    sqlx::query("INSERT INTO clips(job_id,content) VALUES ($1,$2)")
        .bind(id)
        .bind(bytes)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query(
        r#"
        UPDATE jobs
        SET state = 'completed',
            phase = 'completed',
            progress = 100,
            finished_at = now(),
            expires_at = now()+INTERVAL '7 days'
        WHERE id = $1
        "#,
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn run(pool: PgPool) {
    if let Err(e) = run_inner(
        pool,
        std::env::temp_dir().join("ytclip-jobs"),
        "yt-dlp".into(),
        super::number("ACTIVE_DOWNLOADS", 1),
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
    concurrency: u64,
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
    assert!(concurrency > 0);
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
        if tasks.len() >= concurrency as usize {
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
            let id: Uuid = row.get("id");
            let dir = base.join(id.to_string());
            tasks.spawn(async move {
                let result = async {
                    tokio::fs::create_dir(&dir)
                        .await
                        .map_err(|e| e.to_string())?;
                    tokio::time::timeout(
                        Duration::from_secs(super::number("JOB_TIMEOUT_SECONDS", 900)),
                        process(&pool, &row, &dir, &downloader),
                    )
                    .await
                    .map_err(|_| "job timed out".to_string())?
                }
                .await;

                if let Err(error) = result {
                    tracing::warn!(job_id = %id, %error, "job failed");
                    mark_failed(&pool, id, &error).await?;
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

fn verify(probe: &str, audio: bool, expected: f64, precise: bool) -> Result<(), String> {
    let value: serde_json::Value =
        serde_json::from_str(probe).map_err(|_| "invalid media probe")?;
    let streams = value["streams"].as_array().ok_or("missing media streams")?;
    let opus = streams
        .iter()
        .any(|s| s["codec_name"] == "opus" && s["codec_type"] == "audio");
    let video = streams
        .iter()
        .any(|s| s["codec_name"] == "vp9" && s["codec_type"] == "video");
    let format = value["format"]["format_name"].as_str().unwrap_or("");
    let duration = value["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .ok_or("missing media duration")?;
    let tolerance = if precise { 0.25 } else { 10. };
    if !opus
        || (!audio && !video)
        || (audio && streams.iter().any(|s| s["codec_type"] == "video"))
        || !(if audio {
            format.contains("ogg")
        } else {
            format.contains("webm")
        })
        || !duration.is_finite()
        || duration <= 0.
        || (duration - expected).abs() > tolerance
    {
        return Err("unexpected output codec, container, or duration".into());
    }
    Ok(())
}

#[cfg(test)]
pub(crate) async fn test_queue(pool: PgPool) {
    use std::os::unix::fs::PermissionsExt;
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    tokio::fs::create_dir(&root).await.unwrap();
    let fixture = root.join("source.webm");
    assert!(Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=10",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo",
            "-t",
            "1",
            "-c:v",
            "libvpx-vp9",
            "-c:a",
            "libopus"
        ])
        .arg(&fixture)
        .status()
        .await
        .unwrap()
        .success());
    let audio_fixture = root.join("source.opus");
    assert!(Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(&fixture)
        .args(["-vn", "-c:a", "copy"])
        .arg(&audio_fixture)
        .status()
        .await
        .unwrap()
        .success());
    let script = root.join("fake-downloader");
    let fake = format!(
        r#"#!/bin/sh
case "$*" in
    *failfailfai*)
        exit 9
        ;;
    *rejectrejec*)
        exit 0
        ;;
    *--audio-format*)
        printf '%s\n' 'CLIP_READY 10'
        sleep 0.3
        cp '{}' clip.opus
        ;;
    *)
        printf '%s\n' 'CLIP_READY 10'
        sleep 0.3
        cp '{}' clip.webm
        ;;
esac
"#,
        audio_fixture.display(),
        fixture.display()
    );
    tokio::fs::write(&script, fake).await.unwrap();
    tokio::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    let stale = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs(id,url,start_ms,end_ms,mode,precise,state)
        VALUES ($1,'https://youtu.be/abcdefghijk', 0, 1000, 'video', false, 'running')
        "#,
    )
    .bind(stale)
    .execute(&pool)
    .await
    .unwrap();
    // Existing admission tests left queued rows; clear them before exercising this worker.
    sqlx::query("DELETE FROM jobs WHERE state='queued'")
        .execute(&pool)
        .await
        .unwrap();
    for mode in ["video", "audio"] {
        sqlx::query(
            r#"
            INSERT INTO jobs(id,url,start_ms,end_ms,mode,precise)
            VALUES ($1,'https://youtu.be/abcdefghijk', 0, 1000, $2, false)
            "#,
        )
        .bind(Uuid::new_v4())
        .bind(mode)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query(
        r#"
        INSERT INTO jobs(id,url,start_ms,end_ms,mode,precise)
        VALUES ($1,'https://youtu.be/failfailfai', 0, 1000, 'video', false)
        "#,
    )
    .bind(Uuid::new_v4())
    .execute(&pool)
    .await
    .unwrap();
    let rejected = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs(id,url,start_ms,end_ms,mode,precise)
        VALUES ($1,'https://youtu.be/rejectrejec', 0, 1000, 'video', false)
        "#,
    )
    .bind(rejected)
    .execute(&pool)
    .await
    .unwrap();
    let worker = tokio::spawn(run_inner(
        pool.clone(),
        root.join("jobs"),
        script.to_string_lossy().into_owned(),
        1,
    ));
    struct AbortWorker(tokio::task::AbortHandle);
    impl Drop for AbortWorker {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _abort = AbortWorker(worker.abort_handle());
    let outcome = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let running: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM jobs WHERE state='running' AND id<>$1",
            )
            .bind(stale)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert!(running <= 1);

            let inconsistent: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM jobs j JOIN clips c ON c.job_id=j.id WHERE state<>'completed'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(inconsistent, 0);

            let complete: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE state='completed'")
                .fetch_one(&pool)
                .await
                .unwrap();
            let failed: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE state='failed'")
                .fetch_one(&pool)
                .await
                .unwrap();
            if complete == 2 && failed == 3 {
                break;
            }
            assert!(!worker.is_finished(), "worker unexpectedly stopped");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    worker.abort();
    let _ = worker.await;
    tokio::fs::remove_dir_all(root).await.unwrap();
    outcome.unwrap();
    let state: String = sqlx::query_scalar("SELECT state FROM jobs WHERE id=$1")
        .bind(stale)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(state, "failed");
    let error: String = sqlx::query_scalar("SELECT error FROM jobs WHERE id = $1")
        .bind(rejected)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(error, "source must be finite and contain requested range");
    let bytes: Vec<u8> = sqlx::query_scalar("SELECT content FROM clips LIMIT 1")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!bytes.is_empty());
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pool() -> PgPool {
        sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgresql://unused:unused@127.0.0.1:1/unused")
            .unwrap()
    }
    #[test]
    fn authenticated_diagnostics_do_not_include_raw_cookie_lines() {
        assert_eq!(
            authenticated_diagnostic("WARNING: invalid cookie SESSION=private"),
            None
        );
        assert_eq!(
            authenticated_diagnostic("ERROR: cookie value private"),
            Some("yt-dlp error (details omitted for authenticated job)")
        );
        assert_eq!(
            authenticated_diagnostic("ERROR: sign in to confirm, cookie private"),
            Some("YouTube session rejected or expired")
        );
    }

    #[test]
    fn diagnostic_tail_is_bounded_and_redacts_urls() {
        let mut tail = VecDeque::new();
        for _ in 0..20 {
            remember_diagnostic(&mut tail, "old warning");
        }
        remember_diagnostic(&mut tail, "out_time_us=1234");
        remember_diagnostic(
            &mut tail,
            "ERROR: HTTP 403 https://example.test/signed-token",
        );
        assert_eq!(tail.len(), 16);
        assert_eq!(tail.back().unwrap(), "ERROR: HTTP 403 [URL]");
        remember_diagnostic(&mut tail, &"x".repeat(1000));
        assert_eq!(tail.back().unwrap().len(), 512);
    }

    #[test]
    fn ffmpeg_progress_uses_output_time() {
        assert_eq!(ffmpeg_progress("out_time_us=500000", 2.0), Some(25.0));
        assert_eq!(ffmpeg_progress("out_time_us=-1000", 2.0), Some(0.0));
        assert_eq!(ffmpeg_progress("out_time_us=3000000", 2.0), Some(99.0));
        assert_eq!(ffmpeg_progress("out_time_us=N/A", 2.0), None);
        assert_eq!(ffmpeg_progress("progress=continue", 2.0), None);
    }

    #[tokio::test]
    async fn ffmpeg_emits_machine_readable_progress() {
        let output = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-progress",
                "pipe:2",
                "-nostats",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=48000:cl=stereo",
                "-t",
                "1",
                "-f",
                "null",
                "-",
            ])
            .output()
            .await
            .unwrap();
        assert!(output.status.success());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr
            .lines()
            .filter_map(|line| ffmpeg_progress(line, 1.0))
            .any(|p| p >= 90.0));
    }

    #[test]
    fn output_validation() {
        let probe = r#"{
            "streams": [
                {"codec_type": "audio", "codec_name": "opus"},
                {"codec_type": "video", "codec_name": "vp9"}
            ],
            "format": {"format_name": "matroska,webm", "duration": "2.05"}
        }"#;
        assert!(verify(probe, false, 2., true).is_ok());
        assert!(verify(probe, true, 2., true).is_err());
        assert!(verify(&probe.replace("vp9", "h264"), false, 2., true).is_err());
        assert!(verify(probe, false, 10., true).is_err());
    }
    #[tokio::test]
    async fn process_failure() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        let result = command(
            "/bin/sh",
            &[
                "-c".into(),
                "echo 'ERROR: private https://example.test/secret' >&2; exit 7".into(),
            ],
            &dir,
            &pool(),
            Uuid::new_v4(),
            100,
            None,
        )
        .await;
        tokio::fs::remove_dir_all(dir).await.unwrap();
        assert_eq!(result.unwrap_err(), "/bin/sh failed (exit status: 7)");
    }
    #[tokio::test]
    async fn timeout_kills_process_group() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        let args = vec!["-c".into(), "sleep 30 &\necho $! > child.pid\nwait".into()];
        let result = tokio::time::timeout(
            Duration::from_millis(500),
            command("/bin/sh", &args, &dir, &pool(), Uuid::new_v4(), 100, None),
        )
        .await;
        assert!(result.is_err());
        let pid = tokio::fs::read_to_string(dir.join("child.pid"))
            .await
            .unwrap()
            .trim()
            .parse::<i32>()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let status = tokio::fs::read_to_string(format!("/proc/{pid}/stat"))
            .await
            .unwrap_or_default();
        assert!(status.is_empty() || status.split_whitespace().nth(2) == Some("Z"));
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
    #[tokio::test]
    async fn watchdog_runs_after_stdout_closes() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        let args = vec![
            "-c".into(),
            "exec 1>&-\ndd if=/dev/zero of=large bs=1024 count=1 2>/dev/null\nsleep 30".into(),
        ];
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            command("/bin/sh", &args, &dir, &pool(), Uuid::new_v4(), 10, None),
        )
        .await;
        tokio::fs::remove_dir_all(dir).await.unwrap();
        assert!(result.unwrap().unwrap_err().contains("storage limit"));
    }
    #[tokio::test]
    async fn silent_fixture() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        let path = dir.join("fixture.webm");
        let status = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:r=10",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=48000:cl=stereo",
                "-t",
                "1",
                "-c:v",
                "libvpx-vp9",
                "-c:a",
                "libopus",
            ])
            .arg(&path)
            .status()
            .await
            .expect("FFmpeg required for media unit test");
        assert!(status.success());
        let args = vec![
            "-v".into(),
            "error".into(),
            "-show_format".into(),
            "-show_streams".into(),
            "-of".into(),
            "json".into(),
            path.to_string_lossy().into_owned(),
        ];
        let probe = command(
            "ffprobe",
            &args,
            &dir,
            &pool(),
            Uuid::new_v4(),
            1_000_000,
            None,
        )
        .await
        .unwrap();
        assert!(verify(&probe, false, 1., true).is_ok());
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
}
