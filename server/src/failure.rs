/// Why a job failed: a message for the clip's creator, and a detail for operator
/// logs only.
#[derive(Clone, Debug)]
pub struct Failure {
    pub message: String,
    pub detail: String,
}

impl Failure {
    pub fn new(message: &str) -> Self {
        Self {
            message: message.into(),
            detail: message.into(),
        }
    }

    pub fn internal(detail: impl ToString) -> Self {
        Self {
            message: "The server could not create this clip. Try again later".into(),
            detail: detail.to_string(),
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
