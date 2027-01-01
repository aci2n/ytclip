use axum::serve::Listener;
use std::{io, net::SocketAddr, pin::Pin, time::Duration};
use tokio::net::{TcpListener, TcpStream};
use tokio_io_timeout::TimeoutStream;

/// For the server's own requests to other services.
pub fn client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
}

/// The error with its causes, which it does not mention itself. Leaves out the
/// address, which can be secret.
pub fn describe(error: &reqwest::Error) -> String {
    let mut description = match error.status() {
        Some(status) => format!("status {status}"),
        None => "request failed".into(),
    };
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        description.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    description
}

/// Abort stalled socket writes even when the HTTP response body is not polled.
pub struct TimedListener {
    listener: TcpListener,
    write_timeout: Duration,
}

impl TimedListener {
    pub fn new(listener: TcpListener, write_timeout: Duration) -> Self {
        Self {
            listener,
            write_timeout,
        }
    }
}

impl Listener for TimedListener {
    type Io = Pin<Box<TimeoutStream<TcpStream>>>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (socket, address) = Listener::accept(&mut self.listener).await;
        let mut socket = TimeoutStream::new(socket);
        socket.set_write_timeout(Some(self.write_timeout));
        (Box::pin(socket), address)
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.listener.local_addr()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn errors_tell_causes_but_not_addresses() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let request = client().unwrap().get(format!("http://{address}/secret"));
        let error = describe(&request.send().await.unwrap_err());
        assert!(error.contains("refused"), "{error}");
        assert!(!error.contains("secret"), "{error}");
    }

    #[tokio::test]
    async fn stalled_connection_times_out() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut listener = TimedListener::new(listener, Duration::from_millis(100));
        let _client = TcpStream::connect(address).await.unwrap();
        let (mut socket, _) = listener.accept().await;
        let chunk = vec![0; 1024 * 1024];
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Err(error) = socket.write_all(&chunk).await {
                    break error;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(result.kind(), io::ErrorKind::TimedOut);
    }
}
