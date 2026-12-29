//! Tells a Healthchecks.io check how jobs end. It emails the administrator when
//! they start failing, when they work again and when the reports stop.
use std::{process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, sync::watch, time::timeout};

/// Report the problem of the latest job, if any, whenever one ends and at this
/// interval. A problem stays until a job succeeds or the server restarts.
pub async fn run(url: String, mut latest: watch::Receiver<Option<String>>, interval: Duration) {
    loop {
        let problem = latest.borrow_and_update().clone();
        if let Err(error) = report(&url, problem.as_deref()).await {
            tracing::warn!(%error, "health not reported");
        }
        // Stop with the worker.
        if let Ok(Err(_)) = timeout(interval, latest.changed()).await {
            return;
        }
    }
}

async fn report(url: &str, problem: Option<&str>) -> std::io::Result<()> {
    let path = if problem.is_some() { "/fail" } else { "" };
    let mut child = Command::new("curl")
        .args(["--silent", "--fail", "--max-time", "10", "--retry", "2"])
        .args(["--data-raw", problem.unwrap_or_default()])
        // Other processes can see arguments, and the address is a secret.
        .args(["--config", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(format!("url = \"{url}{path}\"\n").as_bytes())
        .await?;
    drop(stdin);
    let status = child.wait().await?;
    if status.success() {
        return Ok(());
    }
    Err(std::io::Error::other(format!("curl failed ({status})")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::Uri, Router};
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn the_latest_problem_is_repeated_until_a_job_succeeds() {
        let (sender, mut requests) = mpsc::unbounded_channel();
        let router = Router::new().fallback(move |uri: Uri, body: String| async move {
            sender.send((uri.path().to_string(), body)).unwrap();
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/check", listener.local_addr().unwrap());
        tokio::spawn(async { axum::serve(listener, router).await });
        let (jobs, latest) = watch::channel(None);
        let reports = tokio::spawn(run(url, latest, Duration::from_millis(200)));
        let success = ("/check".into(), String::new());
        assert_eq!(requests.recv().await.unwrap(), success);
        jobs.send_replace(Some("YouTube is blocking the server".into()));
        let failure = (
            "/check/fail".into(),
            "YouTube is blocking the server".into(),
        );
        while requests.recv().await.unwrap() != failure {}
        assert_eq!(requests.recv().await.unwrap(), failure);
        jobs.send_replace(None);
        while requests.recv().await.unwrap() != success {}
        drop(jobs);
        reports.await.unwrap();
    }
}
