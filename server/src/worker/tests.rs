use super::*;
use tokio::process::Command;

#[test]
fn arguments_keep_safety_filters() {
    let job = Job {
        id: Uuid::nil(),
        url: "https://www.youtube.com/watch?v=abcdefghijk".into(),
        start: 42.817,
        end: 50.5,
        format: Format::find("compatible").unwrap(),
    };
    let arguments = |authenticated, split| arguments(&job, 1000, authenticated, split).join(" ");
    let anonymous = arguments(false, false);
    assert!(anonymous.starts_with("--ignore-config "));
    assert!(anonymous.contains("*42.817-50.5"));
    assert!(anonymous.contains("duration >= 50 & !is_live"));
    assert!(!anonymous.contains("--cookies") && !anonymous.contains("-request_size"));
    let authenticated = arguments(true, true);
    assert!(authenticated.contains("& availability = public"));
    assert!(authenticated.contains("--cookies cookies.txt"));
    assert!(authenticated.contains("-threads 2 -request_size 10M"));
}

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
    let compatible_fixture = root.join("source.mkv");
    for (output, codecs) in [
        (&audio_fixture, ["-vn", "-c:a", "copy"].as_slice()),
        (&compatible_fixture, &["-c:v", "libx264", "-c:a", "aac"]),
    ] {
        assert!(Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&fixture)
            .args(codecs)
            .arg(output)
            .status()
            .await
            .unwrap()
            .success());
    }
    let script = root.join("fake-downloader");
    let cancelled_pid = root.join("cancelled.pid");
    let fake = format!(
        r#"#!/bin/sh
case "$*" in
    *failfailfai*)
        exit 9
        ;;
    *rejectrejec*)
        exit 0
        ;;
    *cancelcance*)
        printf '%s\n' 'CLIP_READY 10'
        printf '%s\n' 'out_time_us=500000' >&2
        echo $$ > '{}'
        sleep 30
        ;;
    *--audio-format*)
        printf '%s\n' 'CLIP_READY 10'
        sleep 0.3
        cp '{}' clip.opus
        ;;
    *mkv*)
        printf '%s\n' 'CLIP_READY 10'
        cp '{}' clip.mkv
        ;;
    *)
        printf '%s\n' 'CLIP_READY 10'
        sleep 0.3
        cp '{}' clip.webm
        ;;
esac
"#,
        cancelled_pid.display(),
        audio_fixture.display(),
        compatible_fixture.display(),
        fixture.display()
    );
    tokio::fs::write(&script, fake).await.unwrap();
    tokio::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    let stale = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs(id,url,start_ms,end_ms,mode,state)
        VALUES ($1,'https://youtu.be/abcdefghijk', 0, 1000, 'video', 'running')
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
    for mode in ["video", "compatible", "audio"] {
        sqlx::query(
            r#"
            INSERT INTO jobs(id,url,start_ms,end_ms,mode)
            VALUES ($1,'https://youtu.be/abcdefghijk', 0, 1000, $2)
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
        INSERT INTO jobs(id,url,start_ms,end_ms,mode)
        VALUES ($1,'https://youtu.be/failfailfai', 0, 1000, 'video')
        "#,
    )
    .bind(Uuid::new_v4())
    .execute(&pool)
    .await
    .unwrap();
    let rejected = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs(id,url,start_ms,end_ms,mode)
        VALUES ($1,'https://youtu.be/rejectrejec', 0, 1000, 'video')
        "#,
    )
    .bind(rejected)
    .execute(&pool)
    .await
    .unwrap();
    let cancelled = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs(id,url,start_ms,end_ms,mode,created_at)
        VALUES ($1,'https://youtu.be/cancelcance', 0, 1000, 'video', now() - INTERVAL '1 hour')
        "#,
    )
    .bind(cancelled)
    .execute(&pool)
    .await
    .unwrap();
    let worker = tokio::spawn(run_inner(
        pool.clone(),
        root.join("jobs"),
        script.to_string_lossy().into_owned(),
        Arc::new(Config::default()),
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
            let (phase, progress): (String, Option<f64>) =
                sqlx::query_as("SELECT phase, progress FROM jobs WHERE id=$1")
                    .bind(cancelled)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            if phase == "downloading" && progress == Some(50.) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let pid = tokio::fs::read_to_string(&cancelled_pid).await.unwrap();
        let process = PathBuf::from(format!("/proc/{}", pid.trim()));
        assert!(process.exists());
        sqlx::query("DELETE FROM jobs WHERE id=$1")
            .bind(cancelled)
            .execute(&pool)
            .await
            .unwrap();
        while process.exists() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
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
                "SELECT count(*) FROM jobs j JOIN clip_chunks c ON c.job_id=j.id WHERE state<>'completed'",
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
            if complete == 3 && failed == 3 {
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
    assert_eq!(
        error,
        "The video must be public, not live, and contain the requested range"
    );
    let complete: bool = sqlx::query_scalar(
        r#"
        SELECT bool_and((thumbnail IS NULL) = (mode = 'audio')) AND bool_and(clip_bytes = (
            SELECT sum(octet_length(content)) FROM clip_chunks WHERE job_id = id
        ))
        FROM jobs
        WHERE state = 'completed'
        "#,
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(complete);
}

/// Chunks must cover the file exactly and in order.
pub(crate) async fn test_publish(pool: &PgPool, id: Uuid, content: &[u8]) {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    tokio::fs::write(&path, content).await.unwrap();
    let clip = Clip {
        path,
        thumbnail: Some(b"image".to_vec()),
    };
    publish(pool, id, &clip).await.unwrap();
    tokio::fs::remove_file(clip.path).await.unwrap();
}
