use crate::metrics::labels;

labels! {
    /// Why a job or lookup failed.
    Reason {
        Internal = "internal",
        Interrupted = "interrupted",
        Cancelled = "cancelled",
        TooLong = "too_long",
        TooLarge = "too_large",
        StorageFull = "storage_full",
        Unsuitable = "unsuitable",
        UnknownAvailability = "unknown_availability",
        LookupTimedOut = "lookup_timed_out",
        AgeRestricted = "age_restricted",
        Blocked = "blocked",
        RateLimited = "rate_limited",
        NoFormat = "no_format",
        RegionLocked = "region_locked",
        Unavailable = "unavailable",
        Refused = "refused",
        ConnectionTimedOut = "connection_timed_out",
    }
}

impl Reason {
    /// What the clip's creator reads.
    pub fn message(self) -> &'static str {
        match self {
            Self::Internal => "The server could not create this clip. Try again later",
            Self::Interrupted => "The server restarted while making this clip. Try again",
            Self::Cancelled => "The clip was cancelled",
            Self::TooLong => "The clip took too long. Try a shorter range",
            Self::TooLarge => "The clip is too large. Choose a shorter range",
            Self::StorageFull => "Not enough storage for this clip. Choose a shorter range",
            Self::Unsuitable | Self::UnknownAvailability => {
                "The video must be public, not live, and contain the requested range"
            }
            Self::LookupTimedOut => "YouTube took too long to respond. Try again",
            Self::AgeRestricted => "This video is age-restricted and cannot be clipped",
            Self::Blocked => "YouTube is blocking the server. Tell the administrator",
            Self::RateLimited => "YouTube is limiting the server's requests. Try again later",
            Self::NoFormat => "This video is not available in the required format",
            Self::RegionLocked => "This video is not available in the server's country",
            Self::Unavailable => "This video is private or unavailable",
            Self::Refused => "YouTube refused the download. Try again later",
            Self::ConnectionTimedOut => "The connection to YouTube timed out. Try again",
        }
    }

    /// Whether the administrator may have to fix something. Otherwise this was
    /// about the video or the clip.
    pub fn alert(self) -> bool {
        match self {
            Self::Internal
            | Self::TooLong
            | Self::UnknownAvailability
            | Self::LookupTimedOut
            | Self::Blocked
            | Self::RateLimited
            | Self::NoFormat
            | Self::Refused
            | Self::ConnectionTimedOut => true,
            Self::Interrupted
            | Self::Cancelled
            | Self::TooLarge
            | Self::StorageFull
            | Self::Unsuitable
            | Self::AgeRestricted
            | Self::RegionLocked
            | Self::Unavailable => false,
        }
    }
}

/// Why a job failed, with a detail for operator logs only.
#[derive(Clone, Debug)]
pub struct Failure {
    pub reason: Reason,
    pub detail: String,
}

impl Failure {
    pub fn new(reason: Reason) -> Self {
        Self {
            reason,
            detail: reason.message().into(),
        }
    }

    pub fn internal(detail: impl ToString) -> Self {
        Self {
            reason: Reason::Internal,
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
