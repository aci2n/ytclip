mod accounts;
mod api;
mod auth;
mod config;
mod cookies;
mod downloads;
mod failure;
mod health;
mod invites;
mod jobs;
mod lookup;
mod media;
mod metrics;
mod network;
mod share;
mod status;
mod storage;
mod subprocess;
mod worker;

use metrics::Metrics;
use sqlx::postgres::PgPoolOptions;
use std::{future::IntoFuture, sync::Arc, time::Duration};
use tokio::sync::{oneshot, Notify, Semaphore};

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
    let pool = PgPoolOptions::new()
        .acquire_timeout(Duration::from_secs(5))
        .connect(&url)
        .await?;
    sqlx::migrate!().run(&pool).await?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "account") {
        return accounts::admin(&pool, &args[1..]).await;
    }
    if args.first().is_some_and(|a| a == "invite") {
        return invites::admin(&pool, &args[1..]).await;
    }
    let config = Arc::new(config::Config::from_env()?);
    if args == ["status"] {
        print!("{}", status::report(&pool, config.storage_bytes).await?);
        return Ok(());
    }
    if !args.is_empty() {
        return Err("usage: ytclip [account | invite | status]".into());
    }
    let mut downloader_version = String::new();
    for program in ["yt-dlp", "ffmpeg", "ffprobe", "deno"] {
        let flag = if program == "ffmpeg" || program == "ffprobe" {
            "-version"
        } else {
            "--version"
        };
        // This also finds out whether the sandbox works.
        let dir = std::env::temp_dir();
        let version = subprocess::run(program, &[flag.into()], &dir, u64::MAX, false, None)
            .await
            .map_err(|failure| format!("{program} unavailable: {}", failure.detail))?;
        if program == "yt-dlp" {
            downloader_version = version.trim().into();
        }
    }
    let submitted = Arc::new(Notify::new());
    let downloads = downloads::Downloads::new(config.max_downloads);
    let requests = Arc::new(Semaphore::new(config.max_requests));
    let metrics: Arc<dyn Metrics> = match &config.metrics_url {
        Some(url) => {
            let sources = metrics::Sources {
                pool: pool.clone(),
                storage_limit: config.storage_bytes,
                requests: requests.clone(),
                max_requests: config.max_requests,
                downloads: downloads.clone(),
                downloader_version,
            };
            metrics::Victoria::start(url, sources)?
        }
        None => Arc::new(metrics::Noop),
    };
    let lookups = lookup::Lookups::new(
        "yt-dlp".into(),
        std::env::temp_dir().join("ytclip-lookups"),
        config.clone(),
        metrics.clone(),
    );
    let app = api::App {
        pool,
        config: config.clone(),
        downloads,
        admissions: Arc::new(Semaphore::new(4)),
        requests,
        submitted: submitted.clone(),
        lookups: lookups.clone(),
        metrics: metrics.clone(),
    };
    // Public requests must not starve the worker of connections. It needs one for
    // its lock, one for the queue and one per job.
    let worker_pool = PgPoolOptions::new()
        .max_connections(config.active_downloads as u32 + 2)
        .connect(&url)
        .await?;
    let mut worker = tokio::spawn(worker::run(
        worker_pool,
        config,
        submitted,
        lookups.clone(),
        metrics,
    ));
    let router = api::router(app);
    let listener = tokio::net::TcpListener::bind(
        std::env::var("LISTEN_ADDR").unwrap_or("127.0.0.1:8080".into()),
    )
    .await?;
    let (stop, stopped) = oneshot::channel();
    let server = axum::serve(
        network::TimedListener::new(listener, Duration::from_secs(30)),
        router,
    )
    .with_graceful_shutdown(async {
        let _ = stopped.await;
    })
    .into_future();
    tokio::pin!(server);
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let shutdown = async {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    };
    tokio::select! {
        result = &mut server => { result?; }
        _ = &mut worker => { return Err("download worker stopped".into()); }
        _ = shutdown => {
            worker.abort();
            lookups.stop();
            let _ = stop.send(());
            server.await?;
        }
    }
    worker.abort();
    let _ = worker.await;
    Ok(())
}

#[cfg(test)]
mod tests;
