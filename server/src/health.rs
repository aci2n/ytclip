//! Reports to checks of Healthchecks.io, which email the administrator when they
//! change.
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

/// Report success or a problem to the check at this address, if there is one,
/// without waiting for it.
pub fn report(url: &Option<String>, problem: Option<String>) {
    let Some(url) = url.clone() else {
        return;
    };
    tokio::spawn(async move {
        if let Err(error) = send(&url, problem.as_deref()).await {
            tracing::warn!(%error, "health not reported");
        }
    });
}

async fn send(url: &str, problem: Option<&str>) -> std::io::Result<()> {
    let path = if problem.is_some() { "/fail" } else { "" };
    let mut child = Command::new("curl")
        .args(["--silent", "--fail", "--max-time", "10"])
        .args(["--retry", "5", "--retry-all-errors"])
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
    async fn successes_and_problems_are_reported() {
        let (sender, mut requests) = mpsc::unbounded_channel();
        let router = Router::new().fallback(move |uri: Uri, body: String| async move {
            sender.send((uri.path().to_string(), body)).unwrap();
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Some(format!("http://{}/check", listener.local_addr().unwrap()));
        tokio::spawn(async { axum::serve(listener, router).await });
        report(&None, None);
        report(&url, None);
        let success = ("/check".into(), String::new());
        assert_eq!(requests.recv().await.unwrap(), success);
        report(&url, Some("YouTube is blocking the server".into()));
        let failure = (
            "/check/fail".into(),
            "YouTube is blocking the server".into(),
        );
        assert_eq!(requests.recv().await.unwrap(), failure);
    }
}
