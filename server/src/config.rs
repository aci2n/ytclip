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

/// Settings read from the environment once, at startup.
#[derive(Clone)]
pub struct Config {
    pub active_downloads: usize,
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
    /// Origin for absolute URLs in link previews.
    pub public_url: String,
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
            account_jobs_per_minute: number("ACCOUNT_JOBS_PER_MINUTE", 5, 10_000)? as i64,
            account_lookups_per_hour: number("ACCOUNT_LOOKUPS_PER_HOUR", 60, 10_000)? as usize,
            account_pending_jobs: number("ACCOUNT_PENDING_JOBS", 20, 10_000)? as i64,
            account_daily_ms: number("ACCOUNT_DAILY_SECONDS", 1800, 86_400_000)? as i64 * 1000,
            max_pending_jobs: number("MAX_PENDING_JOBS", 100, 100_000)? as i64,
            storage_bytes: number("MAX_STORAGE_BYTES", 10_000_000_000, 1_000_000_000_000)? as i64,
            public_url: public_url(variable("PUBLIC_URL"))?,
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
    fn settings_are_validated() {
        let seconds = |value| read("MAX_CLIP_SECONDS", value);
        assert_eq!(seconds("60").unwrap().max_clip_ms, 60_000);
        for invalid in ["0", "-1", "x", "86401"] {
            assert!(seconds(invalid).is_err());
        }
        assert!(read("MAX_STORAGE_BYTES", "1000").is_err());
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
