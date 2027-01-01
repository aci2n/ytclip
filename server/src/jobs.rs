//! Lets the devices of an account submit, list and delete its clips.
use crate::{
    api::{error, internal, read_body, too_many, ApiResult, App},
    auth::Caller,
    metrics::{Deletion, Event, Limit},
};
use axum::{
    extract::{Path, Query, Request, State},
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::json;
use sqlx::{postgres::PgRow, Row};
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug, Deserialize)]
struct ClipRequest {
    url: String,
    start_ms: i64,
    end_ms: i64,
    /// Shown in the creator's job list and on the public share page.
    title: Option<String>,
}

impl ClipRequest {
    fn validate(&mut self, max_ms: i64) -> Result<(), String> {
        if self.start_ms < 0 || self.end_ms <= self.start_ms {
            return Err("invalid clip range".into());
        }
        if self.end_ms - self.start_ms > max_ms {
            return Err(format!("Clips can be up to {} seconds long", max_ms / 1000));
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
        self.url = video_url(&self.url)?;
        Ok(())
    }
}

/// The canonical form of a YouTube video's URL.
fn video_url(url: &str) -> Result<String, String> {
    let u = url::Url::parse(url).map_err(|_| "invalid URL")?;
    if !matches!(u.scheme(), "http" | "https") || !u.username().is_empty() || u.password().is_some()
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
    Ok(format!("https://www.youtube.com/watch?v={id}"))
}

/// Queue a clip, unless a quota or the server's capacity is reached.
pub async fn create(State(app): State<App>, caller: Caller, request: Request) -> ApiResult {
    let mut request: ClipRequest = read_body(request).await?;
    request
        .validate(app.config.max_clip_ms)
        .map_err(|e| error(StatusCode::BAD_REQUEST, &e))?;

    // Limit admissions before they can occupy database connections.
    let wait = tokio::time::timeout(Duration::from_secs(1), app.admissions.acquire());
    let Ok(_permit) = wait.await else {
        app.metrics.record(Event::Refused(Limit::Admissions));
        return Ok(too_many(
            1,
            "Too many clips are being submitted. Try again in a moment",
        ));
    };

    let mut tx = app.pool.begin().await.map_err(internal)?;
    // Serialize admissions globally: queue limits must hold across accounts.
    sqlx::query("SELECT pg_advisory_xact_lock(789632)")
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    // The key can have been revoked while this waited.
    caller.recheck(&mut tx).await?;
    for outdated in [
        "DELETE FROM submissions WHERE created_at < now() - INTERVAL '24 hours'",
        "DELETE FROM jobs WHERE failed_at < now() - INTERVAL '7 days'",
    ] {
        sqlx::query(outdated)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
    }
    let usage = sqlx::query(
        r#"
        SELECT count(*) FILTER (WHERE created_at > now() - INTERVAL '1 minute') AS recent,
               coalesce(sum(duration_ms), 0)::bigint AS duration
        FROM submissions
        WHERE account_id = $1
        "#,
    )
    .bind(caller.account)
    .fetch_one(&mut *tx)
    .await
    .map_err(internal)?;
    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM jobs WHERE account_id = $1 AND state IN ('queued', 'running')",
    )
    .bind(caller.account)
    .fetch_one(&mut *tx)
    .await
    .map_err(internal)?;
    let duration = request.end_ms - request.start_ms;
    if usage.get::<i64, _>("recent") >= app.config.account_jobs_per_minute {
        app.metrics.record(Event::Refused(Limit::JobsPerMinute));
        let limit = app.config.account_jobs_per_minute;
        return Ok(too_many(
            60,
            &format!("Limit of {limit} clips per minute reached. Wait a minute"),
        ));
    }
    if pending >= app.config.account_pending_jobs {
        app.metrics.record(Event::Refused(Limit::PendingJobs));
        let limit = app.config.account_pending_jobs;
        return Ok(too_many(
            60,
            &format!("Limit of {limit} unfinished clips reached. Wait for one to finish"),
        ));
    }
    if usage.get::<i64, _>("duration") + duration > app.config.account_daily_ms {
        app.metrics.record(Event::Refused(Limit::DailyDuration));
        let minutes = app.config.account_daily_ms / 60_000;
        return Ok(too_many(
            3600,
            &format!("Limit of {minutes} clip minutes in 24 hours reached. Try again later"),
        ));
    }
    let queued: i64 =
        sqlx::query_scalar("SELECT count(*) FROM jobs WHERE state IN ('queued', 'running')")
            .fetch_one(&mut *tx)
            .await
            .map_err(internal)?;
    if queued >= app.config.max_pending_jobs {
        app.metrics.record(Event::Refused(Limit::ServerQueue));
        return Ok(too_many(
            60,
            "Too many clips are waiting on the server. Try again later",
        ));
    }
    let id = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO jobs (id, url, start_ms, end_ms, account_id, title)
        VALUES ($1, $2, $3, $4, $5, $6)
        "#,
    )
    .bind(id)
    .bind(&request.url)
    .bind(request.start_ms)
    .bind(request.end_ms)
    .bind(caller.account)
    .bind(&request.title)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;
    sqlx::query("INSERT INTO submissions (id, account_id, duration_ms) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(caller.account)
        .bind(duration)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    tx.commit().await.map_err(internal)?;
    app.submitted.notify_one();
    app.metrics.record(Event::Submitted { clip_ms: duration });
    let job = json!({ "id": id, "share_url": share_url(id) });
    Ok((StatusCode::ACCEPTED, Json(job)).into_response())
}

#[derive(Deserialize)]
struct LookupRequest {
    url: String,
}

/// Look up a video that the caller may clip soon, so that the clip starts faster.
pub async fn prepare(State(app): State<App>, caller: Caller, request: Request) -> ApiResult {
    let request: LookupRequest = read_body(request).await?;
    let url = video_url(&request.url).map_err(|e| error(StatusCode::BAD_REQUEST, &e))?;
    if !app.lookups.prepare(caller.account, &url) {
        app.metrics.record(Event::Refused(Limit::Lookups));
        return Ok(too_many(60, "too many lookups"));
    }
    Ok((StatusCode::ACCEPTED, Json(json!({}))).into_response())
}

/// The share page exists from the start, and tells while the clip is being made.
fn share_url(id: Uuid) -> String {
    format!("/c/{id}")
}

/// All jobs and clips of an account, which is the first parameter.
const JOBS: &str = r#"
    SELECT id, state, progress, error, NULL::bigint AS views,
           title, start_ms, end_ms,
           (extract(epoch FROM created_at) * 1000000)::bigint AS created_us
    FROM jobs
    WHERE account_id = $1
    UNION ALL
    SELECT id, 'completed'::text, 100::double precision, NULL::text, views,
           title, start_ms, end_ms,
           (extract(epoch FROM created_at) * 1000000)::bigint
    FROM clips
    WHERE account_id = $1
"#;

fn job_json(row: &PgRow) -> serde_json::Value {
    let id: Uuid = row.get("id");
    json!({
        "id": id,
        "state": row.get::<String, _>("state"),
        "progress": row.get::<Option<f64>, _>("progress"),
        "error": row.get::<Option<String>, _>("error"),
        "views": row.get::<Option<i64>, _>("views"),
        "title": row.get::<Option<String>, _>("title"),
        "start_ms": row.get::<i64, _>("start_ms"),
        "end_ms": row.get::<i64, _>("end_ms"),
        "share_url": share_url(id),
    })
}

#[derive(Deserialize)]
pub struct Page {
    /// Where to continue: `next` of the page before. The first page has none.
    from: Option<i64>,
}

/// List the caller's jobs and latest clips, newest first. Further pages have older
/// clips only.
pub async fn list(State(app): State<App>, caller: Caller, Query(page): Query<Page>) -> ApiResult {
    let limit = if page.from.is_none() { 10 } else { 50 };
    let mut rows = sqlx::query(&format!(
        r#"
        WITH entries AS ({JOBS})
        SELECT * FROM entries
        WHERE state <> 'completed' AND $2::bigint IS NULL
        UNION ALL (
            SELECT * FROM entries
            WHERE state = 'completed' AND ($2 IS NULL OR created_us <= $2)
            ORDER BY created_us DESC, id
            LIMIT $3
        )
        ORDER BY created_us DESC, id
        "#
    ))
    .bind(caller.account)
    .bind(page.from)
    // One more tells whether there is another page, and where that starts.
    .bind(limit + 1)
    .fetch_all(&app.pool)
    .await
    .map_err(internal)?;
    let is_clip = |row: &PgRow| row.get::<&str, _>("state") == "completed";
    let mut next = None;
    if rows.iter().filter(|row| is_clip(row)).count() as i64 > limit {
        let oldest = rows.iter().rposition(is_clip).unwrap();
        next = Some(rows.remove(oldest).get::<i64, _>("created_us"));
    }
    let jobs: Vec<_> = rows.iter().map(job_json).collect();
    Ok(Json(json!({ "jobs": jobs, "next": next })).into_response())
}

/// One job or clip of the caller's account, to follow its progress.
pub async fn get(State(app): State<App>, caller: Caller, Path(id): Path<Uuid>) -> ApiResult {
    let row = sqlx::query(&format!("SELECT * FROM ({JOBS}) AS jobs WHERE id = $2"))
        .bind(caller.account)
        .bind(id)
        .fetch_optional(&app.pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "The clip was deleted"))?;
    Ok(Json(job_json(&row)).into_response())
}

/// Delete a clip, or cancel it: the worker stops when a running job disappears.
/// Quotas still count it.
pub async fn delete(State(app): State<App>, caller: Caller, Path(id): Path<Uuid>) -> ApiResult {
    let mut deleted = 0;
    // In this order, because finishing a job replaces it with a clip.
    for (query, kind) in [
        (
            "DELETE FROM jobs WHERE id = $1 AND account_id = $2",
            Deletion::JobByUser,
        ),
        (
            "DELETE FROM clips WHERE id = $1 AND account_id = $2",
            Deletion::ClipByUser,
        ),
    ] {
        let count = sqlx::query(query)
            .bind(id)
            .bind(caller.account)
            .execute(&app.pool)
            .await
            .map_err(internal)?
            .rows_affected();
        app.metrics.record(Event::Deleted(kind, count));
        deleted += count;
    }
    if deleted == 0 {
        return Err(error(StatusCode::NOT_FOUND, "The clip was already deleted"));
    }
    Ok(Json(json!({ "id": id })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> ClipRequest {
        ClipRequest {
            url: "https://youtu.be/abcdefghijk".into(),
            start_ms: 0,
            end_ms: 1000,
            title: Some("  A\u{0}\n title ".into()),
        }
    }

    #[test]
    fn titles_are_cleaned() {
        let mut request = valid();
        request.validate(120_000).unwrap();
        assert_eq!(request.title.as_deref(), Some("A title"));
    }

    #[test]
    fn video_urls_become_canonical() {
        for url in [
            "https://www.youtube.com/watch?v=abcdefghijk",
            "https://m.youtube.com/watch?list=example&v=abcdefghijk&t=5s",
            "https://youtu.be/abcdefghijk?t=5",
            "https://youtube.com/shorts/abcdefghijk",
            "https://www.youtube.com/embed/abcdefghijk",
        ] {
            assert_eq!(
                video_url(url).as_deref(),
                Ok("https://www.youtube.com/watch?v=abcdefghijk"),
                "{url}"
            );
        }
        for url in [
            "abcdefghijk",
            "ftp://youtu.be/abcdefghijk",
            "https://user@youtu.be/abcdefghijk",
            "https://youtube.com.evil/watch?v=abcdefghijk",
            "https://www.youtube.com/watch?v=short",
            "https://www.youtube.com/watch?v=abcdefghij%26",
            "https://www.youtube.com/playlist?list=abcdefghijk",
        ] {
            assert!(video_url(url).is_err(), "{url}");
        }
    }

    #[test]
    fn invalid_requests_are_refused() {
        assert!(valid().validate(120_000).is_ok());
        for mut request in [
            ClipRequest {
                start_ms: -1,
                ..valid()
            },
            ClipRequest {
                end_ms: 0,
                ..valid()
            },
            ClipRequest {
                end_ms: 120_001,
                ..valid()
            },
            ClipRequest {
                url: "https://example.com/abcdefghijk".into(),
                ..valid()
            },
        ] {
            assert!(request.validate(120_000).is_err(), "{request:?}");
        }
    }
}
