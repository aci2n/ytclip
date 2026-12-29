/// Why a job failed: a message for the clip's creator, and a detail for operator
/// logs only.
#[derive(Clone, Debug)]
pub struct Failure {
    pub message: String,
    pub detail: String,
    /// Whether the administrator may have to fix something. Otherwise this was
    /// about the video or the clip.
    pub alert: bool,
}

impl Failure {
    pub fn new(message: &str) -> Self {
        Self {
            message: message.into(),
            detail: message.into(),
            alert: false,
        }
    }

    /// A failure that the administrator may have to fix.
    pub fn alert(message: &str) -> Self {
        Self {
            alert: true,
            ..Self::new(message)
        }
    }

    pub fn internal(detail: impl ToString) -> Self {
        Self {
            message: "The server could not create this clip. Try again later".into(),
            detail: detail.to_string(),
            alert: true,
        }
    }
}

impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Self {
        Self::internal(error)
    }
}

impl From<sqlx::Error> for Failure {
    fn from(error: sqlx::Error) -> Self {
        Self::internal(error)
    }
}
