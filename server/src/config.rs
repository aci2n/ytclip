use std::{path::PathBuf, time::Duration};

/// Settings read from the environment once, at startup.
#[derive(Clone)]
pub struct Config {
    pub active_downloads: usize,
    pub max_downloads: usize,
    pub max_clip_ms: i64,
    pub clip_bytes: u64,
    pub job_timeout: Duration,
    pub key_jobs_per_minute: i64,
    pub key_lookups_per_hour: usize,
    pub key_pending_jobs: i64,
    pub key_daily_ms: i64,
    pub max_pending_jobs: i64,
    pub storage_bytes: i64,
    pub youtube_cookies: Option<PathBuf>,
    /// Origin for absolute URLs in link previews.
    pub public_url: Option<String>,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        Self::read(|name| std::env::var(name).ok())
    }

    fn read(variable: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let number = |name: &str, default: u64, max: u64| {
            let value = match variable(name) {
                Some(value) => value.parse().map_err(|_| format!("invalid {name}"))?,
                None => default,
            };
            if value == 0 || value > max {
                return Err(format!("{name} must be between 1 and {max}"));
            }
            Ok(value)
        };
        let config = Self {
            active_downloads: number("ACTIVE_DOWNLOADS", 1, 32)? as usize,
            max_downloads: number("MAX_DOWNLOADS", 16, 128)? as usize,
            max_clip_ms: number("MAX_CLIP_SECONDS", 120, 86_400)? as i64 * 1000,
            clip_bytes: number("MAX_CLIP_BYTES", 100_000_000, 1_000_000_000)?,
            job_timeout: Duration::from_secs(number("JOB_TIMEOUT_SECONDS", 900, 86_400)?),
            key_jobs_per_minute: number("KEY_JOBS_PER_MINUTE", 5, 10_000)? as i64,
            key_lookups_per_hour: number("KEY_LOOKUPS_PER_HOUR", 60, 10_000)? as usize,
            key_pending_jobs: number("KEY_PENDING_JOBS", 20, 10_000)? as i64,
            key_daily_ms: number("KEY_DAILY_SECONDS", 1800, 86_400_000)? as i64 * 1000,
            max_pending_jobs: number("MAX_PENDING_JOBS", 100, 100_000)? as i64,
            storage_bytes: number("MAX_STORAGE_BYTES", 10_000_000_000, 1_000_000_000_000)? as i64,
            public_url: variable("PUBLIC_URL").map(|url| url.trim_end_matches('/').to_string()),
            youtube_cookies: variable("YOUTUBE_COOKIES_FILE").map(PathBuf::from),
        };
        if config.storage_bytes < config.clip_bytes as i64 {
            return Err("MAX_STORAGE_BYTES must fit a clip of MAX_CLIP_BYTES".into());
        }
        Ok(config)
    }
}

#[cfg(test)]
impl Default for Config {
    fn default() -> Self {
        Self::read(|_| None).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_are_validated() {
        let read = |value: &str| {
            Config::read(|name| (name == "MAX_CLIP_SECONDS").then(|| value.to_string()))
        };
        assert_eq!(read("60").unwrap().max_clip_ms, 60_000);
        for invalid in ["0", "-1", "x", "86401"] {
            assert!(read(invalid).is_err());
        }
        let small = |name: &str| (name == "MAX_STORAGE_BYTES").then(|| "1000".to_string());
        assert!(Config::read(small).is_err());
    }
}
