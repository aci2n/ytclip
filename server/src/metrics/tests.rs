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
    let metrics = Victoria::new();
    metrics.record(Event::HealthReportFailed);
    let client = network::client().unwrap();
    metrics.push(&client, &url).await.unwrap();
    let (path, body) = requests.recv().await.unwrap();
    assert_eq!(path, "/import");
    assert!(body.contains("\nytclip_health_report_failures_total 1\n"));
}
