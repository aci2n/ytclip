use super::*;
use crate::metrics::{Recorder, Session};
use crate::tests::{add_account, with_database};
use std::path::PathBuf;
use tokio::process::Command;

#[test]
fn arguments_keep_safety_filters() {
    let job = Job {
        id: Uuid::nil(),
        url: "https://www.youtube.com/watch?v=abcdefghijk".into(),
        start: 42.817,
        end: 50.5,
        waited: 0.,
    };
    let arguments = |authenticated| arguments(&job, 1000, authenticated).join(" ");
    let anonymous = arguments(false);
    assert!(anonymous.starts_with("--ignore-config "));
    assert!(anonymous.contains("*42.817-50.5"));
    assert!(anonymous.contains("duration >= 50 & !is_live"));
    assert!(anonymous.ends_with("--load-info-json info.json"));
    assert!(anonymous.contains("-threads 2 -request_size 10M"));
    let authenticated = arguments(true);
    assert!(authenticated.contains("& availability = public"));
    assert!(!authenticated.contains("--cookies"));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn queue() {
    with_database(check_queue).await;
}

async fn check_queue(pool: PgPool) {
    use std::os::unix::fs::PermissionsExt;
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    tokio::fs::create_dir(&root).await.unwrap();
    let fixture = root.join("source.mkv");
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
            "libx264",
            "-c:a",
            "aac"
        ])
        .arg(&fixture)
        .status()
        .await
        .unwrap()
        .success());
    let script = root.join("fake-downloader");
    let refused = root.join("refused");
    let rejected_once = root.join("rejected");
    let cancelled_pid = root.join("cancelled.pid");
    let fake = format!(
        r#"#!/bin/sh
case "$*" in
    *failfailfai*)
        exit 9
        ;;
    *--load-info-json*)
        ;;
    *)
        # A lookup. Its result tells the download which video it is for.
        echo "$*"
        exit 0
        ;;
esac
case "$* $(cat info.json)" in
    *refuserefus*)
        # Fail the first download only.
        mkdir '{}' && exit 9
        printf '%s\n' 'CLIP_READY 10'
        cp '{}' clip.mkv
        ;;
    *rejectrejec*)
        exit 0
        ;;
    *streamended*)
        # Reject the first download only, as for a live stream that has ended.
        mkdir '{}' && exit 0
        printf '%s\n' 'CLIP_READY 10'
        cp '{}' clip.mkv
        ;;
    *cancelcance*)
        printf '%s\n' 'CLIP_READY 10'
        printf '%s\n' 'out_time_us=500000' >&2
        echo $$ > '{}'
        sleep 30
        ;;
    *)
        printf '%s\n' 'CLIP_READY 10'
        sleep 0.3
        cp '{}' clip.mkv
        ;;
esac
"#,
        refused.display(),
        fixture.display(),
        rejected_once.display(),
        fixture.display(),
        cancelled_pid.display(),
        fixture.display()
    );
    tokio::fs::write(&script, fake).await.unwrap();
    tokio::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    let account = add_account(&pool, "first", "first").await;
    let other = add_account(&pool, "second", "second").await;
    let stale = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, url, start_ms, end_ms, state, account_id)
        VALUES ($1, 'https://youtu.be/abcdefghijk', 0, 1000, 'running', $2)
        "#,
    )
    .bind(stale)
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
    // Accounts take turns, however many jobs one of them queues first.
    let queued = [account, account, account, other, other].map(|account| (Uuid::new_v4(), account));
    for (minute, (id, account)) in queued.iter().enumerate() {
        sqlx::query(
            r#"
            INSERT INTO jobs (id, url, start_ms, end_ms, account_id, created_at)
            VALUES ($1, '', 0, 1000, $2, now() + make_interval(mins => $3))
            "#,
        )
        .bind(id)
        .bind(account)
        .bind(minute as i32)
        .execute(&pool)
        .await
        .unwrap();
    }
    for expected in [0, 3, 1, 4, 2] {
        let job = next_job(&pool).await.unwrap().unwrap();
        assert_eq!(job.id, queued[expected].0);
    }
    assert!(next_job(&pool).await.unwrap().is_none());
    sqlx::query("DELETE FROM jobs WHERE id <> $1")
        .bind(stale)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, url, start_ms, end_ms, account_id)
        VALUES ($1, 'https://youtu.be/abcdefghijk', 0, 1000, $2)
        "#,
    )
    .bind(Uuid::new_v4())
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, url, start_ms, end_ms, account_id)
        VALUES ($1, 'https://youtu.be/failfailfai', 0, 1000, $2)
        "#,
    )
    .bind(Uuid::new_v4())
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
    let rejected = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, url, start_ms, end_ms, account_id)
        VALUES ($1, 'https://youtu.be/rejectrejec', 0, 1000, $2)
        "#,
    )
    .bind(rejected)
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
    let cancelled = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, url, start_ms, end_ms, created_at, account_id)
        VALUES ($1, 'https://youtu.be/cancelcance', 0, 1000, now() - INTERVAL '1 hour', $2)
        "#,
    )
    .bind(cancelled)
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
    // Saved lookups that stopped working are replaced.
    let config = Arc::new(Config::default());
    let downloader = script.to_string_lossy().into_owned();
    let metrics = Arc::new(Recorder::default());
    let lookups = Lookups::new(
        downloader.clone(),
        root.join("lookups"),
        config.clone(),
        metrics.clone(),
    );
    for url in [
        "https://youtu.be/refuserefus",
        "https://youtu.be/streamended",
    ] {
        assert!(lookups.prepare(account, url));
        lookups.saved(url).await.unwrap();
        sqlx::query(
            r#"
            INSERT INTO jobs (id, url, start_ms, end_ms, account_id)
            VALUES ($1, $2, 0, 1000, $3)
            "#,
        )
        .bind(Uuid::new_v4())
        .bind(url)
        .bind(account)
        .execute(&pool)
        .await
        .unwrap();
    }
    let submitted = Arc::new(Notify::new());
    let worker = tokio::spawn(run_inner(
        pool.clone(),
        root.join("jobs"),
        downloader,
        config,
        submitted.clone(),
        lookups,
        metrics.clone(),
    ));
    struct AbortWorker(tokio::task::AbortHandle);
    impl Drop for AbortWorker {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _abort = AbortWorker(worker.abort_handle());
    let outcome = tokio::time::timeout(Duration::from_secs(20), async {
        // Deleting a running job must stop its downloader and free the worker.
        loop {
            let progress: Option<f64> =
                sqlx::query_scalar("SELECT progress FROM jobs WHERE id = $1")
                    .bind(cancelled)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            if progress == Some(50.) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let pid = tokio::fs::read_to_string(&cancelled_pid).await.unwrap();
        let process = PathBuf::from(format!("/proc/{}", pid.trim()));
        assert!(process.exists());
        sqlx::query("DELETE FROM jobs WHERE id = $1")
            .bind(cancelled)
            .execute(&pool)
            .await
            .unwrap();
        while process.exists() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        loop {
            let running: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM jobs WHERE state = 'running' AND id <> $1",
            )
            .bind(stale)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert!(running <= 1);

            let complete: i64 = sqlx::query_scalar("SELECT count(*) FROM clips")
                .fetch_one(&pool)
                .await
                .unwrap();
            let failed: i64 =
                sqlx::query_scalar("SELECT count(*) FROM jobs WHERE state = 'failed'")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            if complete == 3 && failed == 3 {
                break;
            }
            assert!(!worker.is_finished(), "worker unexpectedly stopped");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // An idle worker starts a new job at once when told about it.
        let id = Uuid::new_v4();
        sqlx::query(
            r#"
            INSERT INTO jobs (id, url, start_ms, end_ms, account_id)
            VALUES ($1, 'failfailfai', 0, 1, $2)
            "#,
        )
        .bind(id)
        .bind(account)
        .execute(&pool)
        .await
        .unwrap();
        submitted.notify_one();
        let failed = async {
            loop {
                let state: String = sqlx::query_scalar("SELECT state FROM jobs WHERE id = $1")
                    .bind(id)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
                if state == "failed" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(3), failed)
            .await
            .unwrap();
    })
    .await;
    for event in [
        Event::JobsFailed(Reason::Interrupted, 1),
        Event::JobsFailed(Reason::Internal, 1),
        Event::LookupFailed(Reason::Internal),
        Event::LookupReuse(Reuse::Hit),
        Event::LookupReuse(Reuse::Miss),
        Event::Session(Session::Absent),
    ] {
        assert!(metrics.has(event.clone()), "{event:?}");
    }
    let ended = |outcome| {
        metrics.count(|event| matches!(event, Event::JobEnded(ended, _) if *ended == outcome))
    };
    assert_eq!(ended(JobOutcome::Completed), 3);
    assert_eq!(ended(JobOutcome::Cancelled), 1);
    assert_eq!(metrics.count(|event| *event == Event::JobRetried), 2);
    let published = |event: &Event| matches!(event, Event::Published { .. });
    assert_eq!(metrics.count(published), 3);
    worker.abort();
    let _ = worker.await;
    tokio::fs::remove_dir_all(root).await.unwrap();
    outcome.unwrap();
    let state: String = sqlx::query_scalar("SELECT state FROM jobs WHERE id = $1")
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
    assert_eq!(
        error,
        "The video must be public, not live, and contain the requested range"
    );
    let complete: bool = sqlx::query_scalar(
        r#"
        SELECT bool_and(thumbnail IS NOT NULL) AND bool_and(bytes = (
            SELECT sum(octet_length(content)) FROM clip_chunks WHERE clip_id = id
        ))
        FROM clips
        "#,
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(complete);
}
