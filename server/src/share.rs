//! Everything a share link makes public. Never show account or key details here.
use crate::{
    api::{error, internal, too_many, ApiError, ApiResult, App},
    downloads::Slot,
    media::CONTENT_TYPE,
    metrics::{Event, Limit, Metrics, Page, Transfer},
    storage::CHUNK_BYTES,
};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
};
use sqlx::Row;
use std::sync::Arc;
use uuid::Uuid;

const POLICY: &str =
    "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; \
                      base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Media never changes, so browsers can keep it. A deleted clip can remain in the
/// browsers that played it for this long.
const CACHE: &str = "private, max-age=86400";

/// How often the page of an unfinished clip is loaded again.
const RETRY_SECONDS: &str = "3";

/// Whether a request comes from a chat app or crawler rather than a person.
fn is_preview(headers: &HeaderMap) -> bool {
    let agent = headers
        .get("user-agent")
        .and_then(|agent| agent.to_str().ok());
    let agent = agent.unwrap_or_default().to_lowercase();
    ["bot", "whatsapp", "facebookexternalhit"]
        .iter()
        .any(|name| agent.contains(name))
}

pub async fn page(
    State(app): State<App>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    // Look for a job first, because finishing it replaces it with a clip.
    let job: Option<(String, Option<String>)> =
        sqlx::query_as("SELECT state, title FROM jobs WHERE id = $1")
            .bind(id)
            .fetch_optional(&app.pool)
            .await
            .map_err(internal)?;
    if let Some((state, title)) = job {
        let page = if state == "failed" {
            Page::Failed
        } else {
            Page::Unfinished
        };
        app.metrics.record(Event::PageShown(page));
        return Ok(unfinished_page(&state, title.as_deref()));
    }
    let preview = is_preview(&headers);
    let row = sqlx::query(
        r#"
        UPDATE clips
        SET views = views + $2::int,
            last_viewed_at = CASE WHEN $2 THEN now() ELSE last_viewed_at END
        WHERE id = $1
        RETURNING title, url, start_ms, end_ms, thumbnail IS NOT NULL AS has_image
        "#,
    )
    .bind(id)
    .bind(!preview)
    .fetch_optional(&app.pool)
    .await
    .map_err(internal)?;
    let page = match &row {
        Some(_) if preview => Page::Preview,
        Some(_) => Page::View,
        None => Page::Missing,
    };
    app.metrics.record(Event::PageShown(page));
    let (status, html) = match row {
        Some(row) => {
            let title: Option<String> = row.get("title");
            let html = clip_page(
                id,
                title.as_deref().unwrap_or("Shared clip"),
                row.get("has_image"),
                &Source {
                    url: row.get("url"),
                    start_ms: row.get("start_ms"),
                    end_ms: row.get("end_ms"),
                },
                &app.config.public_url,
            );
            (StatusCode::OK, html)
        }
        None => {
            let text = "<p>This clip was deleted or never existed.</p>";
            (
                StatusCode::NOT_FOUND,
                document("Clip not available", "", text),
            )
        }
    };
    Ok((status, [("content-security-policy", POLICY)], Html(html)).into_response())
}

/// Telegram fetches a page again a minute after a 503, and then shows its preview.
/// A page with another status could remain the preview. Browsers show this one, and
/// load it again until the clip is ready.
fn unfinished_page(state: &str, title: Option<&str>) -> Response {
    let policy = ("content-security-policy", POLICY);
    if state == "failed" {
        let text = "<p>This clip could not be made.</p>";
        let html = document("Clip not available", "", text);
        return (StatusCode::NOT_FOUND, [policy], Html(html)).into_response();
    }
    let html = document(
        &escape(title.unwrap_or("Shared clip")),
        &format!(
            r#"
    <meta http-equiv="refresh" content="{RETRY_SECONDS}">"#
        ),
        "<p>This clip is being made. It will appear here once it is ready.</p>",
    );
    let headers = [policy, ("retry-after", RETRY_SECONDS)];
    (StatusCode::SERVICE_UNAVAILABLE, headers, Html(html)).into_response()
}

pub async fn image(State(app): State<App>, Path(id): Path<Uuid>) -> Result<Response, ApiError> {
    let image: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT thumbnail FROM clips WHERE id = $1 AND thumbnail IS NOT NULL")
            .bind(id)
            .fetch_optional(&app.pool)
            .await
            .map_err(internal)?;
    let image = image.ok_or_else(|| error(StatusCode::NOT_FOUND, "image not found"))?;
    let headers = [("content-type", "image/jpeg"), ("cache-control", CACHE)];
    Ok((headers, image).into_response())
}

/// Reports a response with clip data when its body is dropped.
struct Sending {
    metrics: Arc<dyn Metrics>,
    length: u64,
    sent: u64,
    /// Unless everything was sent.
    outcome: Transfer,
    _slot: Slot,
}

impl Sending {
    fn end(&mut self, outcome: Transfer) {
        self.outcome = outcome;
    }
}

impl Drop for Sending {
    fn drop(&mut self) {
        // The body of a HEAD request is never read.
        if self.sent == 0 && self.outcome == Transfer::CutOff {
            return;
        }
        let outcome = if self.sent == self.length {
            Transfer::Finished
        } else {
            self.outcome
        };
        self.metrics.record(Event::Transferred {
            outcome,
            bytes: self.sent,
        });
    }
}

/// Serve the media file, with single byte ranges.
pub async fn clip(State(app): State<App>, Path(id): Path<Uuid>, headers: HeaderMap) -> ApiResult {
    let row = sqlx::query("SELECT bytes, title FROM clips WHERE id = $1")
        .bind(id)
        .fetch_optional(&app.pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "clip not found"))?;
    let size = row.get::<i64, _>("bytes") as u64;
    let Some(slot) = app.downloads.acquire(id) else {
        app.metrics.record(Event::Refused(Limit::Downloads));
        return Ok(too_many(5, "download capacity reached"));
    };
    let range = headers.get("range");
    let (start, end) = if let Some(range) = range {
        match range.to_str().ok().and_then(|r| byte_range(r, size).ok()) {
            Some(r) => r,
            None => {
                return Ok((
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [
                        ("content-range", format!("bytes */{size}")),
                        ("accept-ranges", "bytes".into()),
                    ],
                )
                    .into_response())
            }
        }
    } else {
        (0, size - 1)
    };
    let pool = app.pool.clone();
    let body = Sending {
        metrics: app.metrics.clone(),
        length: end - start + 1,
        sent: 0,
        outcome: Transfer::CutOff,
        _slot: slot,
    };
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(900);
    let stream = futures_util::stream::try_unfold((start, body), move |(offset, mut body)| {
        let pool = pool.clone();
        async move {
            if offset > end {
                return Ok::<_, std::io::Error>(None);
            }
            if tokio::time::Instant::now() >= deadline {
                body.end(Transfer::TimedOut);
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "download timed out",
                ));
            }
            let chunk = CHUNK_BYTES as u64;
            let count = (end - offset + 1).min(chunk - offset % chunk);
            let read = tokio::time::timeout_at(
                deadline,
                sqlx::query_scalar(
                    r#"
                    SELECT substring(content FROM $3 FOR $4)
                    FROM clip_chunks
                    WHERE clip_id = $1 AND n = $2
                    "#,
                )
                .bind(id)
                .bind((offset / chunk) as i32)
                .bind((offset % chunk + 1) as i32)
                .bind(count as i32)
                .fetch_one(&pool),
            )
            .await;
            body.end(match &read {
                Ok(Ok(_)) => Transfer::CutOff,
                Ok(Err(_)) => Transfer::Failed,
                Err(_) => Transfer::TimedOut,
            });
            let bytes: Vec<u8> = read
                .map_err(std::io::Error::other)?
                .map_err(std::io::Error::other)?;
            if bytes.len() != count as usize {
                body.end(Transfer::Failed);
                return Err(std::io::Error::other("clip deleted during download"));
            }
            body.sent += count;
            Ok(Some((bytes, (offset + count, body))))
        }
    });
    let mut response = (
        if range.is_some() {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        },
        axum::body::Body::from_stream(stream),
    )
        .into_response();
    let h = response.headers_mut();
    h.insert(
        "content-length",
        (end - start + 1).to_string().parse().unwrap(),
    );
    h.insert("accept-ranges", "bytes".parse().unwrap());
    h.insert("content-type", CONTENT_TYPE.parse().unwrap());
    h.insert(
        "content-disposition",
        disposition(id, row.get("title")).parse().unwrap(),
    );
    h.insert("cache-control", CACHE.parse().unwrap());
    // Browsers only keep parts of a file that has a validator.
    h.insert("etag", format!("\"{id}\"").parse().unwrap());
    if range.is_some() {
        h.insert(
            "content-range",
            format!("bytes {start}-{end}/{size}").parse().unwrap(),
        );
    }
    Ok(response)
}

/// One HTTP byte range. Multiple ranges are deliberately unsupported.
fn byte_range(header: &str, size: u64) -> Result<(u64, u64), &'static str> {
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

/// Name downloads after the video. `filename*` is percent-encoded UTF-8.
fn disposition(id: Uuid, title: Option<&str>) -> String {
    let mut header = format!("inline; filename=\"{id}.mp4\"");
    if let Some(title) = title {
        header.push_str("; filename*=UTF-8''");
        for byte in format!("{title}.mp4").bytes() {
            if byte.is_ascii_alphanumeric() || b"-._".contains(&byte) {
                header.push(byte.into());
            } else {
                header.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    header
}

/// The part of the YouTube video that a clip shows.
struct Source {
    url: String,
    start_ms: i64,
    end_ms: i64,
}

/// Format like the userscript: 1:23, 0:42.817 or 1:02:03.
fn timestamp(ms: i64) -> String {
    let (hours, minutes, seconds) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60);
    let mut time = if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes}:{seconds:02}")
    };
    if ms % 1000 > 0 {
        let fraction = format!("{:03}", ms % 1000);
        time = format!("{time}.{}", fraction.trim_end_matches('0'));
    }
    time
}

fn clip_page(id: Uuid, title: &str, has_image: bool, source: &Source, public_url: &str) -> String {
    let title = escape(title);
    let clip = format!("/c/{id}/clip.mp4");
    let range = format!(
        "{}–{}",
        timestamp(source.start_ms),
        timestamp(source.end_ms)
    );
    let start = source.start_ms / 1000;
    let source_url = escape(&format!("{}&t={start}s", source.url));
    let image = format!("/c/{id}/image.jpg");
    let poster = if has_image {
        format!(r#" poster="{image}""#)
    } else {
        String::new()
    };
    // Link previews need absolute URLs.
    let origin = escape(public_url);
    let image = if has_image {
        format!(
            r#"
    <meta property="og:image" content="{origin}{image}">
    <meta property="og:image:type" content="image/jpeg">
    <meta name="twitter:card" content="summary_large_image">"#
        )
    } else {
        String::new()
    };
    let media = format!(
        r#"
    <meta property="og:url" content="{origin}/c/{id}">
    <meta property="og:video" content="{origin}{clip}">
    <meta property="og:video:type" content="{CONTENT_TYPE}">{image}"#
    );
    let metadata = format!(
        r#"
    <meta property="og:site_name" content="ytclip">
    <meta property="og:type" content="website">
    <meta property="og:title" content="{title}">
    <meta property="og:description" content="{range}">{media}"#
    );
    let body = format!(
        r#"<video controls preload="metadata"{poster} src="{clip}"></video>
    <p>{range} from <a href="{source_url}" rel="noopener noreferrer">{source_url}</a></p>
    <p><a href="{clip}" download>Download</a></p>"#
    );
    document(&title, &metadata, &body)
}

/// Every argument must already be safe HTML.
fn document(title: &str, metadata: &str, body: &str) -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>{title}</title>{metadata}
    <style>
      body {{
        max-width: 960px;
        margin: 0 auto;
        padding: 24px 16px;
        background: #0f0f0f;
        color: #f1f1f1;
        font: 16px/1.5 system-ui, sans-serif;
      }}
      h1 {{
        font-size: 20px;
        overflow-wrap: anywhere;
      }}
      video {{
        width: 100%;
        max-height: 75vh;
      }}
      a {{
        color: #3ea6ff;
      }}
    </style>
  </head>
  <body>
    <h1>{title}</h1>
    {body}
  </body>
</html>
"#
    )
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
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
    fn titles_are_escaped_everywhere() {
        let page = clip_page(
            Uuid::nil(),
            "\"><script>alert('x')</script>&",
            false,
            &Source {
                url: "https://www.youtube.com/watch?v=abcdefghijk".into(),
                start_ms: 42_817,
                end_ms: 3_723_500,
            },
            "https://clips.example",
        );
        assert!(!page.contains("<script"));
        assert_eq!(page.matches("&quot;&gt;&lt;script&gt;").count(), 3);
        assert!(page.contains(r#"<video controls preload="metadata" src="/c/"#));
        assert!(page.contains(r#"og:video" content="https://clips.example/c/"#));
        assert!(page.contains("0:42.817–1:02:03.5 from"));
        let source = "https://www.youtube.com/watch?v=abcdefghijk&amp;t=42s";
        assert!(page.contains(&format!(r#"href="{source}""#)));
        assert!(page.contains(&format!(">{source}</a>")));
        assert!(!page.contains("image.jpg"));
    }

    #[test]
    fn downloads_are_named_after_the_video() {
        let id = Uuid::nil();
        let plain = format!("inline; filename=\"{id}.mp4\"");
        assert_eq!(disposition(id, None), plain);
        assert_eq!(
            disposition(id, Some("A/b \"é\"\r\n")),
            format!("{plain}; filename*=UTF-8''A%2Fb%20%22%C3%A9%22%0D%0A.mp4")
        );
    }

    #[test]
    fn link_previews_are_not_views() {
        for (agent, preview) in [
            ("TelegramBot (like TwitterBot)", true),
            ("WhatsApp/2.23.20.0", true),
            (
                "Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0",
                false,
            ),
        ] {
            let headers =
                HeaderMap::from_iter([("user-agent".parse().unwrap(), agent.parse().unwrap())]);
            assert_eq!(is_preview(&headers), preview, "{agent}");
        }
        assert!(!is_preview(&HeaderMap::new()));
    }
}
