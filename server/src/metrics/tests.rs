use super::*;
use axum::{http::Uri, Router};
use tokio::sync::mpsc;

#[tokio::test]
async fn metrics_are_pushed() {
    let (sender, mut requests) = mpsc::unbounded_channel();
    let router = Router::new().fallback(move |uri: Uri, body: String| async move {
        sender.send((uri.path().to_string(), body)).unwrap();
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/import", listener.local_addr().unwrap());
    tokio::spawn(async { axum::serve(listener, router).await });
    let metrics = Victoria::new("2027.01.01");
    metrics.record(Event::HealthReportFailed);
    let client = network::client().unwrap();
    metrics.push(&client, &url).await.unwrap();
    let (path, body) = requests.recv().await.unwrap();
    assert_eq!(path, "/import");
    assert!(body.contains("\nytclip_health_report_failures_total 1\n"));
}

#[test]
fn every_event_is_counted() {
    let metrics = Victoria::new("2027.01.01");
    // Counters with a fixed label start at zero.
    assert!(metrics
        .text()
        .contains("\nytclip_job_failures_total{reason=\"blocked\"} 0\n"));
    let second = Duration::from_secs(1);
    for (event, expected) in [
        (
            Event::Request {
                method: "GET",
                route: "/c/{id}".into(),
                status: 200,
                duration: second,
            },
            r#"http_requests_total{method="GET",route="/c/{id}",status="200"} 1"#,
        ),
        (
            Event::Refused(Limit::Requests),
            r#"refusals_total{limit="requests"} 1"#,
        ),
        (
            Event::Submitted { clip_ms: 1500 },
            "requested_clip_seconds_sum 1.5",
        ),
        (
            Event::Deleted(Deletion::ClipForRoom, 3),
            r#"deletions_total{kind="clip_for_room"} 3"#,
        ),
        (
            Event::Transferred {
                outcome: Transfer::CutOff,
                bytes: 7,
            },
            "sent_bytes_total 7",
        ),
        (
            Event::StepEnded(Step::Trim, second),
            r#"job_step_seconds_count{step="trim"} 1"#,
        ),
        (
            Event::JobEnded(JobOutcome::Failed, second),
            r#"job_seconds_sum{outcome="failed"} 1.0"#,
        ),
        (
            Event::JobsFailed(Reason::Blocked, 2),
            r#"job_failures_total{reason="blocked"} 2"#,
        ),
        (
            Event::LookupEnded(Trigger::Advance, second),
            r#"lookup_seconds_count{trigger="advance"} 1"#,
        ),
    ] {
        metrics.record(event);
        let text = metrics.text();
        assert!(
            text.contains(&format!("\nytclip_{expected}\n")),
            "{expected}\n{text}"
        );
    }
    assert!(metrics
        .text()
        .contains(r#"ytclip_downloader_info{version="2027.01.01"} 1"#));
}

#[tokio::test]
async fn an_unreachable_database_leaves_gaps_only_in_its_own_metrics() {
    let metrics = Victoria::new("2027.01.01");
    let sources = Sources {
        pool: sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(50))
            .connect_lazy("postgresql://127.0.0.1:1/none")
            .unwrap(),
        storage_limit: 100,
        requests: Arc::new(Semaphore::new(3)),
        max_requests: 4,
        downloads: Downloads::new(1),
        downloader_version: String::new(),
    };
    metrics.sample(&sources);
    assert!(metrics.sample_database(&sources).await.is_err());
    let text = metrics.text();
    for expected in [
        "jobs_queued NaN",
        "storage_limit_bytes 100.0",
        "http_requests_active 1.0",
    ] {
        assert!(text.contains(&format!("\nytclip_{expected}\n")), "{text}");
    }
}
