//! Counts what happens in the server, for an optional metrics service.
use crate::{downloads::Downloads, network, status};
use prometheus_client::{
    encoding::text::encode,
    metrics::{counter::Counter, gauge::Gauge},
    registry::Registry,
};
use sqlx::PgPool;
use std::{
    sync::{atomic::AtomicU64, Arc},
    time::Duration,
};
use tokio::{sync::Semaphore, time::Instant};

const PUSH_INTERVAL: Duration = Duration::from_secs(15);

/// Something that happened. Events never tell which account, video, clip or
/// address they are about.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Event {
    HealthReportFailed,
}

pub trait Metrics: Send + Sync {
    fn record(&self, event: Event);
}

pub struct Noop;

impl Metrics for Noop {
    fn record(&self, _: Event) {}
}

/// What to look at before each push.
pub struct Sources {
    pub pool: PgPool,
    pub storage_limit: i64,
    pub requests: Arc<Semaphore>,
    pub max_requests: usize,
    pub downloads: Downloads,
}

type Number = Gauge<f64, AtomicU64>;

/// Pushes metrics to VictoriaMetrics, which has no access to the server itself.
pub struct Victoria {
    registry: Registry,
    health_report_failures: Counter,
    push_failures: Counter,
    jobs_queued: Number,
    jobs_running: Number,
    oldest_queued: Number,
    accounts: Number,
    clips: Number,
    stored: Number,
    storage_limit: Number,
    database_connections: Number,
    database_idle: Number,
    requests_active: Number,
    downloads_active: Number,
    uptime: Number,
}

impl Victoria {
    fn new() -> Self {
        let mut registry = Registry::with_prefix("ytclip");
        let r = &mut registry;
        Self {
            health_report_failures: counter(r, "health_report_failures", "Lost health reports"),
            push_failures: counter(r, "metrics_push_failures", "Failed metrics pushes"),
            jobs_queued: gauge(r, "jobs_queued", "Jobs waiting"),
            jobs_running: gauge(r, "jobs_running", "Jobs running"),
            oldest_queued: gauge(
                r,
                "oldest_queued_job_seconds",
                "Age of the oldest waiting job",
            ),
            accounts: gauge(r, "accounts", "Accounts with an active key"),
            clips: gauge(r, "clips", "Stored clips"),
            stored: gauge(r, "stored_bytes", "Size of all stored clips"),
            storage_limit: gauge(
                r,
                "storage_limit_bytes",
                "Most that stored clips can take up",
            ),
            database_connections: gauge(r, "database_connections", "Connections for requests"),
            database_idle: gauge(r, "database_idle_connections", "Unused connections"),
            requests_active: gauge(r, "http_requests_active", "Requests waiting for a response"),
            downloads_active: gauge(r, "downloads_active", "Clips being sent"),
            uptime: gauge(r, "uptime_seconds", "Time since the server started"),
            registry,
        }
    }

    /// Push to the VictoriaMetrics server at this address from now on.
    pub fn start(url: &str, sources: Sources) -> reqwest::Result<Arc<Self>> {
        let client = network::client()?;
        let url = format!("{url}/api/v1/import/prometheus");
        let metrics = Arc::new(Self::new());
        let pushed = metrics.clone();
        tokio::spawn(async move { pushed.push_forever(&client, &url, &sources).await });
        Ok(metrics)
    }

    async fn push_forever(&self, client: &reqwest::Client, url: &str, sources: &Sources) {
        let started = Instant::now();
        let mut interval = tokio::time::interval(PUSH_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut working = true;
        loop {
            interval.tick().await;
            self.uptime.set(started.elapsed().as_secs_f64());
            let result = match self.sample(sources).await {
                Ok(()) => self.push(client, url).await.map_err(|e| e.to_string()),
                Err(error) => Err(error.to_string()),
            };
            // Counters are cumulative, so the next push makes up for a lost one.
            if let Err(error) = &result {
                self.push_failures.inc();
                if working {
                    tracing::warn!(error, "metrics not pushed");
                }
            }
            working = result.is_ok();
        }
    }

    async fn sample(&self, sources: &Sources) -> Result<(), sqlx::Error> {
        let summary = status::summary(&sources.pool).await?;
        self.jobs_queued.set(summary.queued as f64);
        self.jobs_running.set(summary.running as f64);
        self.oldest_queued
            .set(summary.oldest_seconds.unwrap_or(0) as f64);
        self.accounts.set(summary.accounts as f64);
        self.clips.set(summary.clips as f64);
        self.stored.set(summary.stored as f64);
        self.storage_limit.set(sources.storage_limit as f64);
        self.database_connections.set(sources.pool.size().into());
        self.database_idle.set(sources.pool.num_idle() as f64);
        let free = sources.requests.available_permits();
        self.requests_active
            .set((sources.max_requests - free) as f64);
        self.downloads_active.set(sources.downloads.active() as f64);
        Ok(())
    }

    async fn push(&self, client: &reqwest::Client, url: &str) -> reqwest::Result<()> {
        client
            .post(url)
            .body(self.text())
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }

    fn text(&self) -> String {
        let mut text = String::new();
        encode(&mut text, &self.registry).expect("writing to a string cannot fail");
        text
    }
}

impl Metrics for Victoria {
    fn record(&self, event: Event) {
        match event {
            Event::HealthReportFailed => {
                self.health_report_failures.inc();
            }
        }
    }
}

fn counter(registry: &mut Registry, name: &str, help: &str) -> Counter {
    let metric = Counter::default();
    registry.register(name, help, metric.clone());
    metric
}

fn gauge(registry: &mut Registry, name: &str, help: &str) -> Number {
    let metric = Number::default();
    registry.register(name, help, metric.clone());
    metric
}

#[cfg(test)]
mod tests;
