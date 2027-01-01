//! Reports to checks of Healthchecks.io, which email the administrator when they
//! change.
use crate::{
    metrics::{Event, Metrics},
    network,
};
use std::{sync::Arc, time::Duration};

const ATTEMPTS: u32 = 6;

/// Report success or a problem to the check at this address, if there is one,
/// without waiting for it.
pub fn report(metrics: &Arc<dyn Metrics>, url: &Option<String>, problem: Option<String>) {
    let Some(url) = url.clone() else {
        return;
    };
    let metrics = metrics.clone();
    tokio::spawn(async move {
        if let Err(error) = send(&url, problem.as_deref()).await {
            tracing::warn!(%error, "health not reported");
            metrics.record(Event::HealthReportFailed);
        }
    });
}

async fn send(url: &str, problem: Option<&str>) -> reqwest::Result<()> {
    let path = if problem.is_some() { "/fail" } else { "" };
    let client = network::client()?;
    let mut attempt = 1;
    loop {
        let result = client
            .post(format!("{url}{path}"))
            .body(problem.unwrap_or_default().to_string())
            .send()
            .await
            .and_then(reqwest::Response::error_for_status);
        match result {
            Ok(_) => return Ok(()),
            // The address is a secret.
            Err(error) if attempt == ATTEMPTS => return Err(error.without_url()),
            Err(_) => tokio::time::sleep(Duration::from_secs(1 << (attempt - 1))).await,
        }
        attempt += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metrics::Noop;
    use axum::{http::Uri, Router};
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn successes_and_problems_are_reported() {
        let (sender, mut requests) = mpsc::unbounded_channel();
        let router = Router::new().fallback(move |uri: Uri, body: String| async move {
            sender.send((uri.path().to_string(), body)).unwrap();
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Some(format!("http://{}/check", listener.local_addr().unwrap()));
        tokio::spawn(async { axum::serve(listener, router).await });
        let metrics: Arc<dyn Metrics> = Arc::new(Noop);
        report(&metrics, &None, None);
        report(&metrics, &url, None);
        let success = ("/check".into(), String::new());
        assert_eq!(requests.recv().await.unwrap(), success);
        report(
            &metrics,
            &url,
            Some("YouTube is blocking the server".into()),
        );
        let failure = (
            "/check/fail".into(),
            "YouTube is blocking the server".into(),
        );
        assert_eq!(requests.recv().await.unwrap(), failure);
    }
}
