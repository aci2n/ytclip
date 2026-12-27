//! The public page behind a share link. Never show the source video here.
use crate::{
    api::{internal, ApiError, App},
    media::Format,
};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{Html, IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use sqlx::Row;
use uuid::Uuid;

const POLICY: &str = "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; \
                      base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

pub async fn page(State(app): State<App>, Path(id): Path<Uuid>) -> Result<Response, ApiError> {
    let row = sqlx::query(
        r#"
        SELECT mode, expires_at, CASE WHEN share_title THEN title END AS title
        FROM jobs
        WHERE id = $1 AND state = 'completed' AND expires_at > now()
        "#,
    )
    .bind(id)
    .fetch_optional(&app.pool)
    .await
    .map_err(internal)?;
    let (status, html) = match row {
        Some(row) => {
            let title: Option<String> = row.get("title");
            let html = clip_page(
                id,
                title.as_deref().unwrap_or("Shared clip"),
                Format::find(row.get("mode")).expect("mode allowed by the database"),
                row.get("expires_at"),
                app.config.public_url.as_deref(),
            );
            (StatusCode::OK, html)
        }
        None => {
            let text = "<p>This clip is not ready, was deleted or has expired.</p>";
            (
                StatusCode::NOT_FOUND,
                document("Clip not available", "", text),
            )
        }
    };
    Ok((status, [("content-security-policy", POLICY)], Html(html)).into_response())
}

fn clip_page(
    id: Uuid,
    title: &str,
    format: &Format,
    expires: DateTime<Utc>,
    public_url: Option<&str>,
) -> String {
    let title = escape(title);
    let kind = if format.is_audio() { "audio" } else { "video" };
    let content_type = format.content_type;
    let clip = format!("/api/jobs/{id}/clip");
    let expires = expires.format("%-d %B %Y, %H:%M UTC");
    // Link previews need absolute URLs.
    let media = public_url.map_or(String::new(), |origin| {
        let origin = escape(origin);
        format!(
            r#"
    <meta property="og:url" content="{origin}/c/{id}">
    <meta property="og:{kind}" content="{origin}{clip}">
    <meta property="og:{kind}:type" content="{content_type}">"#
        )
    });
    let metadata = format!(
        r#"
    <meta property="og:site_name" content="ytclip">
    <meta property="og:type" content="website">
    <meta property="og:title" content="{title}">
    <meta property="og:description" content="Available until {expires}">{media}"#
    );
    let body = format!(
        r#"<{kind} controls preload="metadata" src="{clip}"></{kind}>
    <p>Available until {expires}. <a href="{clip}" download>Download</a></p>"#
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
    <meta name="robots" content="noindex">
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
      video,
      audio {{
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
    fn titles_are_escaped_everywhere() {
        let page = clip_page(
            Uuid::nil(),
            "\"><script>alert('x')</script>&",
            Format::find("audio").unwrap(),
            DateTime::UNIX_EPOCH,
            Some("https://clips.example"),
        );
        assert!(!page.contains("<script"));
        assert_eq!(page.matches("&quot;&gt;&lt;script&gt;").count(), 3);
        assert!(page.contains(r#"<audio controls preload="metadata" src="/api/jobs/"#));
        assert!(page.contains(r#"og:audio" content="https://clips.example/api/jobs/"#));
        assert!(page.contains("1 January 1970, 00:00 UTC"));
    }
}
