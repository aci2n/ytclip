mod api;
mod auth;
mod config;
mod cookies;
mod failure;
mod media;
mod model;
mod network;
mod subprocess;
mod worker;

use sqlx::PgPool;
use std::sync::Arc;
use tokio::sync::Semaphore;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("ytclip=info")),
        )
        .init();
    let url = if let Ok(file) = std::env::var("DATABASE_URL_FILE") {
        std::fs::read_to_string(file)?.trim().to_string()
    } else {
        std::env::var("DATABASE_URL")?
    };
    let pool = PgPool::connect(&url).await?;
    sqlx::migrate!().run(&pool).await?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "key") {
        return auth::admin(&pool, &args[1..]).await;
    }
    let config = Arc::new(config::Config::from_env()?);
    for program in ["yt-dlp", "ffmpeg", "ffprobe", "node"] {
        let flag = if program == "ffmpeg" || program == "ffprobe" {
            "-version"
        } else {
            "--version"
        };
        if !tokio::process::Command::new(program)
            .arg(flag)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .await?
            .success()
        {
            return Err(format!("{program} unavailable").into());
        }
    }
    let app = api::App {
        pool: pool.clone(),
        config: config.clone(),
        downloads: Arc::new(Semaphore::new(config.max_downloads)),
        admissions: Arc::new(Semaphore::new(4)),
    };
    let mut worker = tokio::spawn(worker::run(pool, config));
    let router = api::router(app);
    let listener = tokio::net::TcpListener::bind(
        std::env::var("LISTEN_ADDR").unwrap_or("127.0.0.1:8080".into()),
    )
    .await?;
    let server = axum::serve(
        network::TimedListener::new(listener, std::time::Duration::from_secs(30)),
        router,
    )
    .with_graceful_shutdown(async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    });
    tokio::select! {
        result = server => { result?; }
        _ = &mut worker => { return Err("download worker stopped".into()); }
    }
    worker.abort();
    let _ = worker.await;
    Ok(())
}

#[cfg(test)]
mod tests;
