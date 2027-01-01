//! Finds a video's formats and addresses with yt-dlp, possibly before a clip is
//! requested. Results stay in memory for a while.
use crate::{
    config::Config,
    cookies,
    failure::{Failure, Reason},
    metrics::{Event, Metrics, Session, Trigger},
    subprocess,
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::watch, time::Instant};
use uuid::Uuid;

/// YouTube's addresses work for about six hours.
const LIFETIME: Duration = Duration::from_secs(3600);
const TIMEOUT: Duration = Duration::from_secs(120);
const HOUR: Duration = Duration::from_secs(3600);
const MAX_SAVED: usize = 20;
/// Lookups run one at a time, so more would delay jobs that need their own.
const MAX_UNFINISHED: usize = 1;

/// What yt-dlp needs to download a video later. It must not include
/// `webpage_url`: yt-dlp would silently look the video up again.
const FIELDS: &str = "%(.{id,title,ext,duration,is_live,live_status,availability,\
                      extractor,extractor_key,formats,_format_sort_fields})j";

/// Contains signed addresses. Never log it.
pub struct Info {
    pub json: String,
    /// Whether the YouTube session was used.
    pub authenticated: bool,
}

type Outcome = Option<Result<Arc<Info>, Failure>>;

struct Entry {
    started: Instant,
    outcome: watch::Receiver<Outcome>,
}

#[derive(Default)]
struct State {
    /// By video URL.
    entries: HashMap<String, Entry>,
    /// The advance lookups of each account in the last hour.
    recent: Vec<(Uuid, Instant)>,
}

#[derive(Clone)]
pub struct Lookups(Arc<Inner>);

struct Inner {
    downloader: String,
    /// Holds a private directory for each running lookup.
    base: PathBuf,
    config: Arc<Config>,
    state: Mutex<State>,
    /// Concurrent lookups would overwrite each other's refreshed cookies.
    session: tokio::sync::Mutex<()>,
    stop: watch::Sender<bool>,
    metrics: Arc<dyn Metrics>,
}

impl Lookups {
    pub fn new(
        downloader: String,
        base: PathBuf,
        config: Arc<Config>,
        metrics: Arc<dyn Metrics>,
    ) -> Self {
        // A crash can leave copies of the YouTube session behind.
        let _ = std::fs::remove_dir_all(&base);
        Self(Arc::new(Inner {
            downloader,
            base,
            config,
            state: Mutex::default(),
            session: tokio::sync::Mutex::default(),
            stop: watch::channel(false).0,
            metrics,
        }))
    }

    /// End detached lookups when the worker shuts down.
    pub fn stop(&self) {
        self.0.stop.send_replace(true);
    }

    /// Start looking up a video that `account` may clip soon. Returns false if there
    /// are too many lookups.
    pub fn prepare(&self, account: Uuid, url: &str) -> bool {
        let mut state = self.0.state.lock().unwrap();
        if *self.0.stop.borrow() {
            return false;
        }
        state.remove_outdated();
        if state.entries.contains_key(url) {
            return true;
        }
        let used = state
            .recent
            .iter()
            .filter(|(user, _)| *user == account)
            .count();
        let unfinished = state
            .entries
            .values()
            .filter(|entry| entry.outcome.borrow().is_none())
            .count();
        if used >= self.0.config.account_lookups_per_hour || unfinished >= MAX_UNFINISHED {
            return false;
        }
        state.recent.push((account, Instant::now()));
        self.start(&mut state, url, None);
        true
    }

    /// The result of an earlier lookup, waiting for it if necessary.
    pub async fn saved(&self, url: &str) -> Option<Arc<Info>> {
        let outcome = {
            let mut state = self.0.state.lock().unwrap();
            state.remove_outdated();
            state.entries.get(url)?.outcome.clone()
        };
        finished(outcome).await.ok()
    }

    /// Look up a video now, replacing any earlier result.
    pub async fn fresh(&self, url: &str, job_id: Uuid) -> Result<Arc<Info>, Failure> {
        let outcome = self.start(&mut self.0.state.lock().unwrap(), url, Some(job_id));
        finished(outcome).await
    }

    fn start(
        &self,
        state: &mut State,
        url: &str,
        job_id: Option<Uuid>,
    ) -> watch::Receiver<Outcome> {
        let (sender, outcome) = watch::channel(None);
        if state.entries.len() >= MAX_SAVED {
            let oldest = state.entries.iter().min_by_key(|(_, entry)| entry.started);
            if let Some(url) = oldest.map(|(url, _)| url.clone()) {
                state.entries.remove(&url);
            }
        }
        let entry = Entry {
            started: Instant::now(),
            outcome: outcome.clone(),
        };
        state.entries.insert(url.into(), entry);
        let lookups = self.clone();
        let url = url.to_string();
        let trigger = if job_id.is_some() {
            Trigger::Job
        } else {
            Trigger::Advance
        };
        // Not tied to the request or job: its result can serve the next one.
        tokio::spawn(async move {
            let mut stop = lookups.0.stop.subscribe();
            let result = tokio::select! {
                biased;
                _ = stop.wait_for(|stopped| *stopped) => return,
                result = lookups.0.run(&url, trigger) => result,
            };
            if let Err(failure) = &result {
                lookups
                    .0
                    .metrics
                    .record(Event::LookupFailed(failure.reason));
                tracing::warn!(?job_id, detail = failure.detail, "lookup failed");
            }
            sender.send_replace(Some(result.map(Arc::new)));
        });
        outcome
    }
}

impl State {
    /// Failures are not kept either: the next attempt can succeed.
    fn remove_outdated(&mut self) {
        self.entries.retain(|_, entry| {
            entry.started.elapsed() < LIFETIME && !matches!(*entry.outcome.borrow(), Some(Err(_)))
        });
        self.recent.retain(|(_, started)| started.elapsed() < HOUR);
    }
}

async fn finished(mut outcome: watch::Receiver<Outcome>) -> Result<Arc<Info>, Failure> {
    match outcome.wait_for(Option::is_some).await {
        Ok(outcome) => outcome.clone().unwrap(),
        Err(_) => Err(Failure::internal("lookup stopped")),
    }
}

impl Inner {
    async fn run(&self, url: &str, trigger: Trigger) -> Result<Info, Failure> {
        let _session = self.session.lock().await;
        let started = Instant::now();
        let dir = self.base.join(Uuid::new_v4().to_string());
        tokio::fs::create_dir_all(&dir).await?;
        let result = tokio::time::timeout(TIMEOUT, self.look_up(url, &dir))
            .await
            .unwrap_or_else(|_| Err(Failure::new(Reason::LookupTimedOut)));
        self.metrics
            .record(Event::LookupEnded(trigger, started.elapsed()));
        let _ = tokio::fs::remove_dir_all(&dir).await;
        result
    }

    async fn look_up(&self, url: &str, dir: &Path) -> Result<Info, Failure> {
        let session = match &self.config.youtube_cookies {
            Some(path) => cookies::prepare(path, dir)
                .await
                .map_err(Failure::internal)?,
            None => None,
        };
        let authenticated = session.is_some();
        let args = arguments(url, authenticated);
        let limit = self.config.clip_bytes;
        let output =
            subprocess::run(&self.downloader, &args, dir, limit, authenticated, None).await;
        // yt-dlp also refreshes cookies when it fails.
        let session = match &session {
            Some(session) => session.save(dir).await.unwrap_or_else(|error| {
                tracing::warn!(%error, "YouTube session not updated");
                Session::Failed
            }),
            None => Session::Absent,
        };
        self.metrics.record(Event::Session(session));
        Ok(Info {
            json: output?,
            authenticated,
        })
    }
}

fn arguments(url: &str, authenticated: bool) -> Vec<String> {
    let mut args = vec![
        "--ignore-config",
        "--no-cache-dir",
        "--no-playlist",
        "--no-remote-components",
        "--socket-timeout",
        "20",
        "--extractor-retries",
        "2",
        "--retry-sleep",
        "extractor:exp=1:8",
        "--sleep-requests",
        "1",
        "--color",
        "never",
        "--print",
        FIELDS,
    ];
    if authenticated {
        args.extend(["--cookies", "cookies.txt"]);
    }
    args.push(url);
    args.into_iter().map(Into::into).collect()
}

#[cfg(test)]
mod tests;
