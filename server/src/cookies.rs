use crate::metrics::Session as Outcome;
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// The operator's cookie file, as it was when a lookup started.
pub struct Session {
    source: PathBuf,
    content: String,
}

/// Copy the session into the lookup's temporary directory for yt-dlp to update.
/// A missing file or one without cookies keeps the lookup unauthenticated.
pub async fn prepare(source: &Path, directory: &Path) -> Result<Option<Session>, String> {
    let Some(content) = read_source(source).await? else {
        return Ok(None);
    };
    if !validate(&content)? {
        return Ok(None);
    }
    write_private(&directory.join("cookies.txt"), &content)
        .await
        .map_err(|_| "cannot prepare YouTube cookies")?;
    Ok(Some(Session {
        source: source.into(),
        content,
    }))
}

impl Session {
    /// Write cookies refreshed by the lookup back to the file: YouTube rejects
    /// reused older values. Skip jars that YouTube logged out, and never replace
    /// a file uploaded while the lookup was running.
    pub async fn save(&self, directory: &Path) -> Result<Outcome, String> {
        let jar = tokio::fs::read_to_string(directory.join("cookies.txt"))
            .await
            .map_err(|_| "cannot read refreshed YouTube cookies")?;
        let refreshed = youtube_only(&jar);
        if read_source(&self.source).await?.as_ref() != Some(&self.content) {
            return Ok(Outcome::Kept);
        }
        if !validate(&refreshed)? || !logged_in(&refreshed) {
            if logged_in(&self.content) {
                tracing::warn!("YouTube ended the configured session");
                return Ok(Outcome::Ended);
            }
            return Ok(Outcome::Kept);
        }
        let temporary = self
            .source
            .with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let replace = async {
            write_private(&temporary, &refreshed).await?;
            tokio::fs::rename(&temporary, &self.source).await
        };
        if replace.await.is_err() {
            let _ = tokio::fs::remove_file(&temporary).await;
            return Err("cannot save refreshed YouTube cookies".into());
        }
        Ok(Outcome::Refreshed)
    }
}

pub async fn write_private(path: &Path, content: &str) -> std::io::Result<()> {
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .await?;
    file.write_all(content.as_bytes()).await?;
    file.flush().await
}

fn cookie_fields(line: &str) -> Vec<&str> {
    line.strip_prefix("#HttpOnly_")
        .unwrap_or(line)
        .split('\t')
        .collect()
}

fn is_youtube(domain: &str) -> bool {
    let domain = domain.trim_start_matches('.');
    domain == "youtube.com" || domain.ends_with(".youtube.com")
}

/// yt-dlp can add cookies from other hosts, such as media servers.
fn youtube_only(jar: &str) -> String {
    let mut result = String::from("# Netscape HTTP Cookie File\n");
    for line in jar.lines() {
        if is_youtube(cookie_fields(line)[0]) {
            result.push_str(line);
            result.push('\n');
        }
    }
    result
}

/// YouTube clears LOGIN_INFO when it ends a session.
fn logged_in(jar: &str) -> bool {
    jar.lines()
        .any(|line| cookie_fields(line).get(5) == Some(&"LOGIN_INFO"))
}

async fn read_source(source: &Path) -> Result<Option<String>, String> {
    let metadata = match tokio::fs::metadata(source).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("cannot read configured YouTube cookies".into()),
    };
    if !metadata.is_file() || metadata.len() > 512_000 {
        return Err("invalid YouTube cookie file size or type".into());
    }
    tokio::fs::read_to_string(source)
        .await
        .map(Some)
        .map_err(|_| "cannot read configured YouTube cookies".into())
}

fn validate(content: &str) -> Result<bool, String> {
    let mut lines = content.lines();
    if !matches!(
        lines.next(),
        Some("# Netscape HTTP Cookie File" | "# HTTP Cookie File")
    ) {
        return Err("YouTube cookies must use Netscape cookie format".into());
    }
    let mut found = false;
    for line in lines {
        let line = if let Some(line) = line.strip_prefix("#HttpOnly_") {
            line
        } else if line.starts_with('#') || line.is_empty() {
            continue;
        } else {
            line
        };
        let fields: Vec<_> = line.split('\t').collect();
        if fields.len() != 7
            || !matches!(fields[1], "TRUE" | "FALSE")
            || !fields[2].starts_with('/')
            || !matches!(fields[3], "TRUE" | "FALSE")
            || fields[4].parse::<u64>().is_err()
            || fields[5].is_empty()
        {
            return Err("invalid YouTube cookie entry".into());
        }
        if !is_youtube(fields[0]) {
            return Err("cookie file must contain only YouTube cookies".into());
        }
        found = true;
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn accepts_only_youtube_netscape_entries() {
        let header = "# Netscape HTTP Cookie File\n";
        assert!(!validate(header).unwrap());
        assert!(validate(&format!(
            "{header}#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSESSION\tfixture\n"
        ))
        .unwrap());
        for invalid in [
            "example.com\tFALSE\t/\tTRUE\t0\tSESSION\tfixture",
            "youtube.com.evil\tFALSE\t/\tTRUE\t0\tSESSION\tfixture",
            ".youtube.com\tTRUE\t/\tTRUE\tinvalid\tSESSION\tfixture",
            "malformed",
        ] {
            assert!(validate(&format!("{header}{invalid}\n")).is_err());
        }
    }

    #[tokio::test]
    async fn copies_configured_file_to_private_writable_job_file() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        let source = dir.join("configured");
        let content =
            "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSESSION\tfixture\n";
        tokio::fs::write(&source, content).await.unwrap();
        tokio::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o400))
            .await
            .unwrap();
        assert!(prepare(&source, &dir).await.unwrap().is_some());
        let copy = dir.join("cookies.txt");
        assert_eq!(
            tokio::fs::metadata(&copy)
                .await
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(tokio::fs::read_to_string(copy).await.unwrap(), content);
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn refreshed_cookies_are_written_back() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let source = root.join("cookies.txt");
        let job = root.join("job");
        let copy = job.join("cookies.txt");
        let jar = |name: &str, value: &str| {
            format!(
                "# Netscape HTTP Cookie File\n\
                 #HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t{name}\t{value}\n"
            )
        };
        let refreshed = jar("LOGIN_INFO", "refreshed");
        let uploaded = jar("LOGIN_INFO", "uploaded");
        let other_host = ".googlevideo.com\tTRUE\t/\tTRUE\t0\tOTHER\tfixture\n";
        tokio::fs::create_dir_all(&job).await.unwrap();
        assert!(prepare(&source, &job).await.unwrap().is_none());

        tokio::fs::write(&source, jar("LOGIN_INFO", "initial"))
            .await
            .unwrap();
        let session = prepare(&source, &job).await.unwrap().unwrap();
        tokio::fs::write(&copy, format!("{refreshed}{other_host}"))
            .await
            .unwrap();
        session.save(&job).await.unwrap();
        assert_eq!(tokio::fs::read_to_string(&source).await.unwrap(), refreshed);
        let mode = tokio::fs::metadata(&source)
            .await
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);

        // A logged-out jar must not replace the working session.
        tokio::fs::remove_file(&copy).await.unwrap();
        let session = prepare(&source, &job).await.unwrap().unwrap();
        tokio::fs::write(&copy, jar("OTHER", "x")).await.unwrap();
        session.save(&job).await.unwrap();
        assert_eq!(tokio::fs::read_to_string(&source).await.unwrap(), refreshed);

        // Neither may a job that started before a new upload.
        tokio::fs::write(&source, &uploaded).await.unwrap();
        tokio::fs::write(&copy, jar("LOGIN_INFO", "late"))
            .await
            .unwrap();
        session.save(&job).await.unwrap();
        assert_eq!(tokio::fs::read_to_string(&source).await.unwrap(), uploaded);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
