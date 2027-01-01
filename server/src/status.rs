//! Operator's view of recent failures, queue and storage.
use chrono::{DateTime, Utc};
use sqlx::{PgPool, Row};
use std::fmt::Write;
use uuid::Uuid;

pub struct Summary {
    pub queued: i64,
    pub running: i64,
    /// Age of the oldest waiting job.
    pub oldest_seconds: Option<i64>,
    pub clips: i64,
    /// Bytes of all clips.
    pub stored: i64,
    /// With at least one active key.
    pub accounts: i64,
}

pub async fn summary(pool: &PgPool) -> Result<Summary, sqlx::Error> {
    let row = sqlx::query(
        r#"
        SELECT count(*) FILTER (WHERE state = 'queued') AS queued,
               count(*) FILTER (WHERE state = 'running') AS running,
               extract(epoch FROM now() - min(created_at)
                   FILTER (WHERE state = 'queued'))::bigint AS oldest_seconds,
               (SELECT count(*) FROM clips) AS clips,
               (SELECT coalesce(sum(bytes), 0)::bigint FROM clips) AS stored,
               (SELECT count(DISTINCT account_id) FROM api_keys WHERE NOT revoked) AS accounts
        FROM jobs
        "#,
    )
    .fetch_one(pool)
    .await?;
    Ok(Summary {
        queued: row.get("queued"),
        running: row.get("running"),
        oldest_seconds: row.get("oldest_seconds"),
        clips: row.get("clips"),
        stored: row.get("stored"),
        accounts: row.get("accounts"),
    })
}

pub async fn report(pool: &PgPool, storage_limit: i64) -> Result<String, sqlx::Error> {
    let summary = summary(pool).await?;
    let oldest = summary
        .oldest_seconds
        .map_or("none".into(), |seconds| format!("{seconds}s"));
    let mut report = format!(
        "Queue: {} waiting, {} running; oldest waiting: {}\nStorage: {} / {} bytes\n",
        summary.queued, summary.running, oldest, summary.stored, storage_limit,
    );

    for hours in [24, 168] {
        let failures = sqlx::query(
            r#"
            SELECT error, count(*) AS failures, max(failed_at) AS latest
            FROM jobs
            WHERE state = 'failed' AND failed_at >= now() - make_interval(hours => $1)
            GROUP BY error
            ORDER BY failures DESC, error
            "#,
        )
        .bind(hours)
        .fetch_all(pool)
        .await?;
        writeln!(report, "\nFailures in the last {hours} hours:").unwrap();
        if failures.is_empty() {
            writeln!(report, "None").unwrap();
        }
        for failure in failures {
            writeln!(
                report,
                "{}  {}  {}",
                failure.get::<i64, _>("failures"),
                failure.get::<DateTime<Utc>, _>("latest"),
                failure
                    .get::<Option<String>, _>("error")
                    .as_deref()
                    .unwrap_or("Unknown error"),
            )
            .unwrap();
        }
    }

    let recent = sqlx::query(
        r#"
        SELECT id, account_id, url, failed_at, error
        FROM jobs
        WHERE state = 'failed' AND failed_at >= now() - INTERVAL '7 days'
        ORDER BY failed_at DESC, id
        LIMIT 20
        "#,
    )
    .fetch_all(pool)
    .await?;
    writeln!(report, "\nMost recent failed jobs (last 7 days):").unwrap();
    if recent.is_empty() {
        writeln!(report, "None").unwrap();
    }
    for job in recent {
        writeln!(
            report,
            "{}  {}  {}  {}  {}",
            job.get::<DateTime<Utc>, _>("failed_at"),
            job.get::<Uuid, _>("id"),
            job.get::<Uuid, _>("account_id"),
            job.get::<String, _>("url"),
            job.get::<Option<String>, _>("error")
                .as_deref()
                .unwrap_or("Unknown error"),
        )
        .unwrap();
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{add_account, with_database};

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL; run make test-db"]
    async fn reports_recent_failures_and_queue() {
        with_database(check_report).await;
    }

    async fn check_report(pool: PgPool) {
        let account = add_account(&pool, "test", "test").await;
        let empty = report(&pool, 1000).await.unwrap();
        assert!(empty.contains("0 waiting, 0 running; oldest waiting: none"));
        assert!(empty.contains("Storage: 0 / 1000 bytes"));
        for (state, age, error) in [
            ("failed", 1, Some("Recent")),
            ("failed", 2, Some("Recent")),
            ("failed", 48, Some("Older")),
            ("failed", 192, Some("Expired")),
            ("queued", 1, None),
            ("running", 1, None),
        ] {
            sqlx::query(
                r#"
                INSERT INTO jobs (id, account_id, url, start_ms, end_ms, state,
                                  created_at, failed_at, error)
                VALUES (gen_random_uuid(), $1, 'https://youtu.be/abcdefghijk', 0, 1000,
                        $2, now() - make_interval(hours => $3),
                        CASE WHEN $2 = 'failed' THEN now() - make_interval(hours => $3) END, $4)
                "#,
            )
            .bind(account)
            .bind(state)
            .bind(age)
            .bind(error)
            .execute(&pool)
            .await
            .unwrap();
        }
        let report = report(&pool, 1000).await.unwrap();
        assert!(report.contains("1 waiting, 1 running; oldest waiting: "));
        assert!(!report.contains("oldest waiting: none"));
        let (day, week) = report
            .split_once("Failures in the last 168 hours:")
            .unwrap();
        assert!(day.contains("Recent"));
        assert!(!day.contains("Older"));
        assert!(week.contains("Recent") && week.contains("Older"));
        assert!(week.contains(&account.to_string()));
        assert!(week.contains("https://youtu.be/abcdefghijk"));
        assert!(!report.contains("Expired"));
    }
}
