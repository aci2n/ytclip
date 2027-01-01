use sqlx::PgPool;
use std::{os::unix::fs::PermissionsExt, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Command,
};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run make test-db"]
async fn shutdown_stops_jobs_before_draining_downloads() {
    let mut url = url::Url::parse(&std::env::var("TEST_DATABASE_URL").unwrap()).unwrap();
    let admin = PgPool::connect(url.as_str()).await.unwrap();
    let name = format!("test_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE DATABASE {name}"))
        .execute(&admin)
        .await
        .unwrap();
    url.set_path(&name);
    let pool = PgPool::connect(url.as_str()).await.unwrap();
    sqlx::migrate!().run(&pool).await.unwrap();
    let outcome = tokio::spawn(check_shutdown(pool.clone(), url)).await;
    pool.close().await;
    sqlx::query(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .execute(&admin)
        .await
        .unwrap();
    outcome.unwrap();
}

struct Directory(PathBuf);

impl Drop for Directory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn check_shutdown(pool: PgPool, database: url::Url) {
    let root = Directory(std::env::temp_dir().join(Uuid::new_v4().to_string()));
    let dir = &root.0;
    std::fs::create_dir(dir).unwrap();
    let program = dir.join("yt-dlp");
    std::fs::write(
        &program,
        format!(
            r#"#!/bin/sh
case "$*" in
    *--version*) exit 0 ;;
    *--load-info-json*)
        echo $$ > pid
        for i in $(seq 400); do
            [ -d '{dir}' ] && [ ! -f '{dir}/release' ] || break
            sleep 0.05
        done
        exit 9
        ;;
    *) echo "$*" ;;
esac
"#,
            dir = dir.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::os::unix::fs::symlink(&program, dir.join("deno")).unwrap();

    let account = Uuid::new_v4();
    sqlx::query("INSERT INTO accounts (id, name) VALUES ($1, 'test')")
        .bind(account)
        .execute(&pool)
        .await
        .unwrap();
    let clip = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO clips (id, account_id, url, start_ms, end_ms, bytes, created_at)
        VALUES ($1, $2, '', 0, 1000, 33554432, now())
        "#,
    )
    .bind(clip)
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"
        INSERT INTO clip_chunks (clip_id, n, content)
        SELECT $1, n, decode(repeat('00', 1048576), 'hex')
        FROM generate_series(0, 31) AS n
        "#,
    )
    .bind(clip)
    .execute(&pool)
    .await
    .unwrap();

    let first = Uuid::new_v4();
    // Its downloader can only write to the directory of the job.
    let pid_file = dir.join(format!("ytclip-jobs/{first}/pid"));
    let second = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, account_id, url, start_ms, end_ms, created_at)
        VALUES ($1, $3, 'https://youtu.be/firstfirstf', 0, 1000, now() - INTERVAL '1 minute'),
               ($2, $3, 'https://youtu.be/secondsecon', 0, 1000, now())
        "#,
    )
    .bind(first)
    .bind(second)
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();

    let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = socket.local_addr().unwrap();
    drop(socket);
    let path = std::env::join_paths(
        std::iter::once(dir.clone())
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let mut server = Command::new(env!("CARGO_BIN_EXE_ytclip"))
        .env("PATH", path)
        .env("TMPDIR", dir)
        .env("DATABASE_URL", database.as_str())
        .env_remove("DATABASE_URL_FILE")
        .env_remove("YOUTUBE_COOKIES_FILE")
        .env_remove("HC_ALIVE_URL")
        .env_remove("HC_CLIPS_URL")
        .env_remove("METRICS_URL")
        .env("PUBLIC_URL", format!("http://{address}"))
        .env("LISTEN_ADDR", address.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let result = tokio::time::timeout(Duration::from_secs(15), async {
        let mut download = loop {
            if let Ok(socket) = TcpStream::connect(address).await {
                break socket;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        download
            .write_all(
                format!("GET /c/{clip}/clip.mp4 HTTP/1.1\r\nHost: {address}\r\n\r\n").as_bytes(),
            )
            .await
            .unwrap();
        let mut response = [0; 17];
        download.read_exact(&mut response).await.unwrap();
        assert!(response.starts_with(b"HTTP/1.1 200"));
        let pid: u32 = loop {
            if let Ok(contents) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = contents.trim().parse() {
                    break pid;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        assert_eq!(
            unsafe { libc::kill(server.id().unwrap() as i32, libc::SIGTERM) },
            0
        );
        // Wait until graceful shutdown has stopped accepting new connections.
        while TcpStream::connect(address).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let process = PathBuf::from(format!("/proc/{pid}"));
        tokio::time::timeout(Duration::from_secs(3), async {
            while process.exists() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("downloader still running during shutdown");
        std::fs::write(dir.join("release"), "").unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        let queued: String = sqlx::query_scalar("SELECT state FROM jobs WHERE id = $1")
            .bind(second)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(queued, "queued", "started another job during shutdown");
        assert!(
            server.try_wait().unwrap().is_none(),
            "download did not hold server open"
        );
        drop(download);
        assert!(server.wait().await.unwrap().success());
    })
    .await;
    result.unwrap();
}
