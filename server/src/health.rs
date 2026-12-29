//! Tells a Healthchecks.io check how jobs end. It emails the administrator when
//! they start failing and when they work again.
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

/// Report a problem, or that a clip was made.
pub async fn report(url: &str, problem: Option<&str>) -> std::io::Result<()> {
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
    async fn problems_and_successes_are_reported() {
        let (sender, mut requests) = mpsc::unbounded_channel();
        let router = Router::new().fallback(move |uri: Uri, body: String| async move {
            sender.send((uri.path().to_string(), body)).unwrap();
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/check", listener.local_addr().unwrap());
        tokio::spawn(async { axum::serve(listener, router).await });
        report(&url, Some("YouTube is blocking the server"))
            .await
            .unwrap();
        report(&url, None).await.unwrap();
        let failure = (
            "/check/fail".into(),
            "YouTube is blocking the server".into(),
        );
        assert_eq!(requests.recv().await.unwrap(), failure);
        let success = ("/check".into(), String::new());
        assert_eq!(requests.recv().await.unwrap(), success);
    }
}
