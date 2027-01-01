use std::{path::PathBuf, time::Duration};

/// The origin in PUBLIC_URL, without a trailing slash.
pub fn public_url(value: Option<String>) -> Result<String, String> {
    let value = value.ok_or("Set PUBLIC_URL to the public server origin")?;
    let invalid = || "PUBLIC_URL must be an HTTPS origin or loopback HTTP origin".to_string();
    let url = url::Url::parse(&value).map_err(|_| invalid())?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let secure = url.scheme() == "https" || (url.scheme() == "http" && loopback);
    let origin = url.origin().ascii_serialization();
    if !secure || url.as_str() != format!("{origin}/") {
        return Err(invalid());
    }
    Ok(origin)
}

/// Fixed limits and installation settings read at startup.
#[derive(Clone)]
pub struct Config {
    pub active_downloads: usize,
    pub max_requests: usize,
    pub max_downloads: usize,
    pub max_clip_ms: i64,
    pub clip_bytes: u64,
    pub job_timeout: Duration,
    pub account_jobs_per_minute: i64,
    pub account_lookups_per_hour: usize,
    pub account_pending_jobs: i64,
    pub account_daily_ms: i64,
    pub max_pending_jobs: i64,
    pub storage_bytes: i64,
    pub youtube_cookies: Option<PathBuf>,
    /// Secret addresses of Healthchecks.io checks.
    pub hc_alive_url: Option<String>,
    pub hc_clips_url: Option<String>,
    /// Origin of a VictoriaMetrics server.
    pub metrics_url: Option<String>,
    /// Origin for absolute URLs in link previews.
    pub public_url: String,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        Self::read(|name| std::env::var(name).ok())
    }

    fn read(variable: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        Ok(Self {
            active_downloads: 1,
            max_requests: 64,
            max_downloads: 16,
            // Keep in sync with LONGEST in client/src/range.js.
            max_clip_ms: 120_000,
            clip_bytes: 100_000_000,
            job_timeout: Duration::from_secs(900),
            account_jobs_per_minute: 5,
            account_lookups_per_hour: 60,
            account_pending_jobs: 20,
            account_daily_ms: 1_800_000,
            max_pending_jobs: 100,
            storage_bytes: 10_000_000_000,
            public_url: public_url(variable("PUBLIC_URL"))?,
            youtube_cookies: variable("YOUTUBE_COOKIES_FILE").map(PathBuf::from),
            hc_alive_url: variable("HC_ALIVE_URL"),
            hc_clips_url: variable("HC_CLIPS_URL"),
            metrics_url: variable("METRICS_URL"),
        })
    }
}

#[cfg(test)]
impl Default for Config {
    fn default() -> Self {
        Self::read(|name| (name == "PUBLIC_URL").then(|| "https://clips.example".into())).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Read the configuration with this setting and a valid PUBLIC_URL.
    fn read(setting: &str, value: &str) -> Result<Config, String> {
        Config::read(|name| match name {
            _ if name == setting => Some(value.into()),
            "PUBLIC_URL" => Some("https://clips.example".into()),
            _ => None,
        })
    }

    #[test]
    fn limits_are_fixed() {
        let config = Config::default();
        assert_eq!(config.active_downloads, 1);
        assert_eq!(config.max_requests, 64);
        assert_eq!(config.max_downloads, 16);
        assert_eq!(config.max_clip_ms, 120_000);
        assert_eq!(config.clip_bytes, 100_000_000);
        assert_eq!(config.job_timeout, Duration::from_secs(900));
        assert_eq!(config.account_jobs_per_minute, 5);
        assert_eq!(config.account_lookups_per_hour, 60);
        assert_eq!(config.account_pending_jobs, 20);
        assert_eq!(config.account_daily_ms, 1_800_000);
        assert_eq!(config.max_pending_jobs, 100);
        assert_eq!(config.storage_bytes, 10_000_000_000);
    }

    #[test]
    fn a_secure_public_origin_is_required() {
        assert!(Config::read(|_| None).is_err());
        for origin in [
            "https://clips.example",
            "https://clips.example:8443",
            "http://localhost:8080",
            "http://127.0.0.1:8080",
            "http://[::1]:8080",
        ] {
            for value in [origin.to_string(), format!("{origin}/")] {
                assert_eq!(read("PUBLIC_URL", &value).unwrap().public_url, origin);
            }
        }
        for invalid in [
            "",
            "clips.example",
            "http://clips.example",
            "https://user:pass@clips.example",
            "https://clips.example/path",
            "https://clips.example/?query=1",
            "https://clips.example/#fragment",
        ] {
            assert!(read("PUBLIC_URL", invalid).is_err(), "{invalid}");
        }
    }
}
