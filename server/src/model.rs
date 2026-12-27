use crate::media::Format;
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct Request {
    pub url: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub mode: String,
    /// Shown in the creator's own job list.
    pub title: Option<String>,
    /// Also show the title on the public share page.
    #[serde(default)]
    pub share_title: bool,
}
impl Request {
    pub fn validate(&mut self, max_ms: i64) -> Result<(), String> {
        if self.start_ms < 0 || self.end_ms <= self.start_ms {
            return Err("invalid clip range".into());
        }
        if self.end_ms - self.start_ms > max_ms {
            return Err(format!("Clips can be up to {} seconds long", max_ms / 1000));
        }
        if Format::find(&self.mode).is_none() {
            return Err("mode must be video, compatible or audio".into());
        }
        self.title = self.title.take().and_then(|title| {
            let title: String = title
                .chars()
                .filter(|c| !c.is_control())
                .take(200)
                .collect();
            let title = title.trim();
            (!title.is_empty()).then(|| title.into())
        });
        let u = url::Url::parse(&self.url).map_err(|_| "invalid URL")?;
        if !matches!(u.scheme(), "http" | "https")
            || !u.username().is_empty()
            || u.password().is_some()
        {
            return Err("invalid YouTube URL".into());
        }
        let id = match u.host_str().unwrap_or("") {
            "youtu.be" => u.path().trim_start_matches('/').to_string(),
            "youtube.com" | "www.youtube.com" | "m.youtube.com" => {
                if u.path() == "/watch" {
                    u.query_pairs()
                        .find(|(k, _)| k == "v")
                        .map(|(_, v)| v.into_owned())
                        .unwrap_or_default()
                } else {
                    u.path()
                        .strip_prefix("/shorts/")
                        .or_else(|| u.path().strip_prefix("/embed/"))
                        .unwrap_or("")
                        .into()
                }
            }
            _ => return Err("YouTube URL required".into()),
        };
        if id.len() != 11
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        {
            return Err("invalid video ID".into());
        }
        self.url = format!("https://www.youtube.com/watch?v={id}");
        Ok(())
    }
}
/// One HTTP byte range. Multiple ranges are deliberately unsupported.
pub fn byte_range(header: &str, size: u64) -> Result<(u64, u64), &'static str> {
    let value = header.strip_prefix("bytes=").ok_or("invalid range")?;
    let (start, end) = value.split_once('-').ok_or("invalid range")?;
    if size == 0 || value.contains(',') {
        return Err("unsatisfiable range");
    }
    if start.is_empty() {
        let n: u64 = end.parse().map_err(|_| "invalid suffix")?;
        if n == 0 {
            return Err("empty suffix");
        }
        return Ok((size.saturating_sub(n), size - 1));
    }
    let start: u64 = start.parse().map_err(|_| "invalid start")?;
    let end = if end.is_empty() {
        size - 1
    } else {
        end.parse::<u64>().map_err(|_| "invalid end")?.min(size - 1)
    };
    if start >= size || end < start {
        return Err("unsatisfiable range");
    }
    Ok((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ranges() {
        assert_eq!(byte_range("bytes=2-5", 10), Ok((2, 5)));
        assert_eq!(byte_range("bytes=-3", 10), Ok((7, 9)));
        assert_eq!(byte_range("bytes=8-", 10), Ok((8, 9)));
        assert_eq!(byte_range("bytes=0-100", 10), Ok((0, 9)));
        for value in ["bytes=10-", "bytes=4-2", "bytes=-0", "bytes=0-1,3-4", "x"] {
            assert!(byte_range(value, 10).is_err());
        }
    }
    #[test]
    fn ignores_fields_from_older_clients() {
        let request = r#"{
            "url": "https://youtu.be/abcdefghijk",
            "start_ms": 0,
            "end_ms": 1000,
            "mode": "video",
            "precise": true
        }"#;
        assert!(serde_json::from_str::<Request>(request).is_ok());
    }
    #[test]
    fn validation() {
        let mut r = Request {
            url: "https://youtu.be/abcdefghijk".into(),
            start_ms: 0,
            end_ms: 120000,
            mode: "audio".into(),
            title: Some("  A\u{0}\n title ".into()),
            share_title: false,
        };
        assert!(r.validate(120000).is_ok());
        assert_eq!(r.title.as_deref(), Some("A title"));
        r.url = "https://youtube.com.evil/watch?v=abcdefghijk".into();
        assert!(r.validate(120000).is_err());
        r.start_ms = -1;
        assert!(r.validate(120000).is_err());
    }
}
