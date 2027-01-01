//! Counts what happens in the server, for an optional metrics service.
use crate::{downloads::Downloads, failure::Reason, network, status};
use prometheus_client::{
    encoding::{text::encode, EncodeMetric},
    metrics::{counter::Counter, family::Family, gauge::Gauge, histogram::Histogram, TypedMetric},
    registry::{Metric, Registry},
};
use sqlx::PgPool;
use std::{
    fmt::Debug,
    marker::PhantomData,
    sync::{atomic::AtomicU64, Arc},
    time::Duration,
};
use tokio::{sync::Semaphore, time::Instant};

const PUSH_INTERVAL: Duration = Duration::from_secs(15);
const DATABASE_TIMEOUT: Duration = Duration::from_secs(5);

/// A fixed set of values for a label.
pub trait Label: Copy + 'static {
    const ALL: &'static [Self];
    fn label(self) -> &'static str;
}

macro_rules! labels {
    ($(
        $(#[$attribute:meta])*
        $name:ident { $($value:ident = $label:literal,)+ }
    )+) => {
        $(
            $(#[$attribute])*
            #[derive(Clone, Copy, Debug, PartialEq)]
            pub enum $name {
                $($value,)+
            }

            impl crate::metrics::Label for $name {
                const ALL: &'static [Self] = &[$(Self::$value,)+];

                fn label(self) -> &'static str {
                    match self {
                        $(Self::$value => $label,)+
                    }
                }
            }
        )+
    };
}
pub(crate) use labels;

labels! {
    /// Why a request was refused although it was valid.
    Limit {
        Requests = "requests",
        Admissions = "admissions",
        JobsPerMinute = "jobs_per_minute",
        PendingJobs = "pending_jobs",
        DailyDuration = "daily_duration",
        ServerQueue = "server_queue",
        Lookups = "lookups",
        Downloads = "downloads",
        DeviceLinks = "device_links",
    }
    KeyProblem {
        Missing = "missing",
        Invalid = "invalid",
    }
    Invite {
        Created = "created",
        Redeemed = "redeemed",
    }
    /// What a share link showed, and to whom.
    Page {
        View = "view",
        Preview = "preview",
        Unfinished = "unfinished",
        Failed = "failed",
        Missing = "missing",
    }
    Transfer {
        Finished = "finished",
        CutOff = "cut_off",
        TimedOut = "timed_out",
        Failed = "failed",
    }
    Deletion {
        JobByUser = "job_by_user",
        ClipByUser = "clip_by_user",
        ClipForRoom = "clip_for_room",
    }
    JobOutcome {
        Completed = "completed",
        Failed = "failed",
        Cancelled = "cancelled",
    }
    Step {
        Download = "download",
        Trim = "trim",
        Probe = "probe",
        Thumbnail = "thumbnail",
        Publish = "publish",
    }
    /// What a lookup was started for.
    Trigger {
        Advance = "advance",
        Job = "job",
    }
    /// Whether a job could use an earlier lookup.
    Reuse {
        Hit = "hit",
        Miss = "miss",
    }
    /// What became of the YouTube session in a lookup.
    Session {
        Absent = "absent",
        Refreshed = "refreshed",
        Kept = "kept",
        Ended = "ended",
        Failed = "failed",
    }
}

/// Something that happened. Events never tell which account, video, clip or
/// address they are about.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    Request {
        method: &'static str,
        /// The route's pattern, without IDs.
        route: String,
        status: u16,
        duration: Duration,
    },
    Refused(Limit),
    KeyRejected(KeyProblem),
    Invite(Invite),
    Submitted {
        clip_ms: i64,
    },
    Deleted(Deletion, u64),
    PageShown(Page),
    Transferred {
        outcome: Transfer,
        bytes: u64,
    },
    JobStarted {
        waited: f64,
    },
    JobRetried,
    /// This also counts failed steps.
    StepEnded(Step, Duration),
    ThumbnailMissing,
    JobEnded(JobOutcome, Duration),
    JobsFailed(Reason, u64),
    Published {
        bytes: i64,
    },
    LookupReuse(Reuse),
    LookupEnded(Trigger, Duration),
    LookupFailed(Reason),
    Session(Session),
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
    pub downloader_version: String,
}

type Number = Gauge<f64, AtomicU64>;
type Labels<const N: usize> = [(&'static str, String); N];

/// One metric for each value of a label. All exist from the start, so that charts
/// show zero instead of nothing.
struct By<L, M> {
    key: &'static str,
    family: Family<Labels<1>, M, fn() -> M>,
    values: PhantomData<fn(L)>,
}

impl<L: Label, M: Clone + EncodeMetric + TypedMetric + Send + Sync + Debug + 'static> By<L, M> {
    fn new(
        registry: &mut Registry,
        key: &'static str,
        name: &str,
        help: &str,
        create: fn() -> M,
    ) -> Self {
        let family = Family::new_with_constructor(create);
        registry.register(name, help, family.clone());
        let metrics = Self {
            key,
            family,
            values: PhantomData,
        };
        for value in L::ALL {
            metrics.of(*value);
        }
        metrics
    }

    fn of(&self, value: L) -> M {
        let labels = [(self.key, value.label().to_string())];
        self.family.get_or_create_owned(&labels)
    }
}

/// Pushes metrics to VictoriaMetrics, which has no access to the server itself.
pub struct Victoria {
    registry: Registry,
    requests: Family<Labels<3>, Counter>,
    request_seconds: Family<Labels<1>, Histogram, fn() -> Histogram>,
    refusals: By<Limit, Counter>,
    rejected_keys: By<KeyProblem, Counter>,
    invites: By<Invite, Counter>,
    clip_seconds: Histogram,
    deletions: By<Deletion, Counter>,
    pages: By<Page, Counter>,
    transfers: By<Transfer, Counter>,
    sent_bytes: Counter,
    queue_seconds: Histogram,
    retries: Counter,
    step_seconds: By<Step, Histogram>,
    missing_thumbnails: Counter,
    job_seconds: By<JobOutcome, Histogram>,
    job_failures: By<Reason, Counter>,
    clip_bytes: Histogram,
    lookup_reuse: By<Reuse, Counter>,
    lookup_seconds: By<Trigger, Histogram>,
    lookup_failures: By<Reason, Counter>,
    sessions: By<Session, Counter>,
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
    fn new(downloader_version: &str) -> Self {
        let mut registry = Registry::with_prefix("ytclip");
        let r = &mut registry;
        let versions = Family::<Labels<1>, Gauge>::default();
        let version = [("version", downloader_version.to_string())];
        versions.get_or_create_owned(&version).set(1);
        r.register("downloader_info", "Version of yt-dlp", versions);
        let request_seconds = Family::new_with_constructor(request_time as fn() -> Histogram);
        r.register(
            "http_request_seconds",
            "Time until a response starts",
            request_seconds.clone(),
        );
        Self {
            requests: add(r, "http_requests", "Responses", Family::default()),
            request_seconds,
            refusals: By::new(
                r,
                "limit",
                "refusals",
                "Requests over a limit",
                Counter::default,
            ),
            rejected_keys: By::new(
                r,
                "problem",
                "rejected_keys",
                "Requests without a valid key",
                Counter::default,
            ),
            invites: By::new(
                r,
                "event",
                "invites",
                "Device links created and invites redeemed",
                Counter::default,
            ),
            clip_seconds: add(
                r,
                "requested_clip_seconds",
                "Length of accepted clips",
                Histogram::new([5., 10., 15., 30., 45., 60., 90., 120.]),
            ),
            deletions: By::new(
                r,
                "kind",
                "deletions",
                "Deleted jobs and clips",
                Counter::default,
            ),
            pages: By::new(
                r,
                "kind",
                "pages",
                "Responses of share pages",
                Counter::default,
            ),
            transfers: By::new(
                r,
                "outcome",
                "transfers",
                "Responses with clip data",
                Counter::default,
            ),
            sent_bytes: add(r, "sent_bytes", "Clip data sent", Counter::default()),
            queue_seconds: add(r, "job_queue_seconds", "Time jobs waited", work_time()),
            retries: add(
                r,
                "job_retries",
                "Jobs that needed a second lookup",
                Counter::default(),
            ),
            step_seconds: By::new(
                r,
                "step",
                "job_step_seconds",
                "Time for each step of a job",
                work_time,
            ),
            missing_thumbnails: add(
                r,
                "missing_thumbnails",
                "Clips without a preview image",
                Counter::default(),
            ),
            job_seconds: By::new(
                r,
                "outcome",
                "job_seconds",
                "Time to make a clip, without waiting",
                work_time,
            ),
            job_failures: By::new(r, "reason", "job_failures", "Failed jobs", Counter::default),
            clip_bytes: add(
                r,
                "published_clip_bytes",
                "Size of new clips",
                Histogram::new([1e6, 2e6, 5e6, 1e7, 2e7, 3e7, 5e7, 7.5e7, 1e8]),
            ),
            lookup_reuse: By::new(
                r,
                "result",
                "lookup_reuse",
                "Jobs with and without an earlier lookup",
                Counter::default,
            ),
            lookup_seconds: By::new(
                r,
                "trigger",
                "lookup_seconds",
                "Time for lookups",
                work_time,
            ),
            lookup_failures: By::new(
                r,
                "reason",
                "lookup_failures",
                "Failed lookups",
                Counter::default,
            ),
            sessions: By::new(
                r,
                "result",
                "youtube_sessions",
                "The YouTube session after each lookup",
                Counter::default,
            ),
            health_report_failures: add(
                r,
                "health_report_failures",
                "Lost health reports",
                Counter::default(),
            ),
            push_failures: add(
                r,
                "metrics_push_failures",
                "Failed metrics pushes",
                Counter::default(),
            ),
            jobs_queued: add(r, "jobs_queued", "Jobs waiting", Number::default()),
            jobs_running: add(r, "jobs_running", "Jobs running", Number::default()),
            oldest_queued: add(
                r,
                "oldest_queued_job_seconds",
                "Age of the oldest waiting job",
                Number::default(),
            ),
            accounts: add(
                r,
                "accounts",
                "Accounts with an active key",
                Number::default(),
            ),
            clips: add(r, "clips", "Stored clips", Number::default()),
            stored: add(
                r,
                "stored_bytes",
                "Size of all stored clips",
                Number::default(),
            ),
            storage_limit: add(
                r,
                "storage_limit_bytes",
                "Most that stored clips can take up",
                Number::default(),
            ),
            database_connections: add(
                r,
                "database_connections",
                "Connections for requests",
                Number::default(),
            ),
            database_idle: add(
                r,
                "database_idle_connections",
                "Unused connections",
                Number::default(),
            ),
            requests_active: add(
                r,
                "http_requests_active",
                "Requests waiting for a response",
                Number::default(),
            ),
            downloads_active: add(r, "downloads_active", "Clips being sent", Number::default()),
            uptime: add(
                r,
                "uptime_seconds",
                "Time since the server started",
                Number::default(),
            ),
            registry,
        }
    }

    /// Push to the VictoriaMetrics server at this address from now on.
    pub fn start(url: &str, sources: Sources) -> reqwest::Result<Arc<Self>> {
        let client = network::client()?;
        // Without its own series for each start, a counter that is back at its old
        // value by the first push would hide what happened since.
        let start = chrono::Utc::now().timestamp();
        // VictoriaMetrics' page to explore metrics only lists those with a job.
        let labels = format!("extra_label=job=ytclip&extra_label=start={start}");
        let url = format!("{url}/api/v1/import/prometheus?{labels}");
        let metrics = Arc::new(Self::new(&sources.downloader_version));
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
            self.sample(sources);
            if let Err(error) = self.sample_database(sources).await {
                tracing::warn!(error, "metrics lack the state of the database");
            }
            let result = self.push(client, url).await;
            // Counters are cumulative, so the next push makes up for a lost one.
            if let Err(error) = &result {
                self.push_failures.inc();
                if working {
                    let error = network::describe(error);
                    tracing::warn!(error, "metrics not pushed");
                }
            }
            working = result.is_ok();
        }
    }

    fn sample(&self, sources: &Sources) {
        self.storage_limit.set(sources.storage_limit as f64);
        self.database_connections.set(sources.pool.size().into());
        self.database_idle.set(sources.pool.num_idle() as f64);
        let free = sources.requests.available_permits();
        self.requests_active
            .set((sources.max_requests - free) as f64);
        self.downloads_active.set(sources.downloads.active() as f64);
    }

    /// A busy database must not keep the other metrics from being pushed.
    async fn sample_database(&self, sources: &Sources) -> Result<(), String> {
        let summary = tokio::time::timeout(DATABASE_TIMEOUT, status::summary(&sources.pool))
            .await
            .map_err(|error| error.to_string())
            .and_then(|summary| summary.map_err(|error| error.to_string()));
        let known = summary.as_ref().ok();
        // Old values must not look current.
        let set = |gauge: &Number, value: fn(&status::Summary) -> i64| {
            gauge.set(known.map_or(f64::NAN, |summary| value(summary) as f64));
        };
        set(&self.jobs_queued, |summary| summary.queued);
        set(&self.jobs_running, |summary| summary.running);
        set(&self.oldest_queued, |summary| {
            summary.oldest_seconds.unwrap_or(0)
        });
        set(&self.accounts, |summary| summary.accounts);
        set(&self.clips, |summary| summary.clips);
        set(&self.stored, |summary| summary.stored);
        summary.map(|_| ())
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
            Event::Request {
                method,
                route,
                status,
                duration,
            } => {
                let seconds = self
                    .request_seconds
                    .get_or_create_owned(&[("route", route.clone())]);
                seconds.observe(duration.as_secs_f64());
                let labels = [
                    ("method", method.to_string()),
                    ("route", route),
                    ("status", status.to_string()),
                ];
                self.requests.get_or_create_owned(&labels).inc();
            }
            Event::Refused(limit) => increment(&self.refusals.of(limit), 1),
            Event::KeyRejected(problem) => increment(&self.rejected_keys.of(problem), 1),
            Event::Invite(invite) => increment(&self.invites.of(invite), 1),
            Event::Submitted { clip_ms } => self.clip_seconds.observe(clip_ms as f64 / 1000.),
            Event::Deleted(deletion, count) => increment(&self.deletions.of(deletion), count),
            Event::PageShown(page) => increment(&self.pages.of(page), 1),
            Event::Transferred { outcome, bytes } => {
                increment(&self.transfers.of(outcome), 1);
                increment(&self.sent_bytes, bytes);
            }
            Event::JobStarted { waited } => self.queue_seconds.observe(waited),
            Event::JobRetried => increment(&self.retries, 1),
            Event::StepEnded(step, duration) => {
                self.step_seconds.of(step).observe(duration.as_secs_f64());
            }
            Event::ThumbnailMissing => increment(&self.missing_thumbnails, 1),
            Event::JobEnded(outcome, duration) => {
                self.job_seconds.of(outcome).observe(duration.as_secs_f64());
            }
            Event::JobsFailed(reason, count) => increment(&self.job_failures.of(reason), count),
            Event::Published { bytes } => self.clip_bytes.observe(bytes as f64),
            Event::LookupReuse(reuse) => increment(&self.lookup_reuse.of(reuse), 1),
            Event::LookupEnded(trigger, duration) => {
                let seconds = self.lookup_seconds.of(trigger);
                seconds.observe(duration.as_secs_f64());
            }
            Event::LookupFailed(reason) => increment(&self.lookup_failures.of(reason), 1),
            Event::Session(session) => increment(&self.sessions.of(session), 1),
            Event::HealthReportFailed => increment(&self.health_report_failures, 1),
        }
    }
}

fn increment(counter: &Counter, count: u64) {
    counter.inc_by(count);
}

fn request_time() -> Histogram {
    Histogram::new([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1., 2.5, 5.])
}

/// For jobs, which can take up to 15 minutes.
fn work_time() -> Histogram {
    Histogram::new([
        0.1, 0.5, 1., 2.5, 5., 10., 15., 20., 30., 45., 60., 120., 300., 900.,
    ])
}

fn add<M: Metric + Clone>(registry: &mut Registry, name: &str, help: &str, metric: M) -> M {
    registry.register(name, help, metric.clone());
    metric
}

/// Remembers events, for tests.
#[cfg(test)]
#[derive(Default)]
pub struct Recorder(std::sync::Mutex<Vec<Event>>);

#[cfg(test)]
impl Recorder {
    pub fn count(&self, matches: impl Fn(&Event) -> bool) -> usize {
        let events = self.0.lock().unwrap();
        events.iter().filter(|event| matches(event)).count()
    }

    pub fn has(&self, event: Event) -> bool {
        self.count(|recorded| *recorded == event) > 0
    }
}

#[cfg(test)]
impl Metrics for Recorder {
    fn record(&self, event: Event) {
        self.0.lock().unwrap().push(event);
    }
}

#[cfg(test)]
mod tests;
