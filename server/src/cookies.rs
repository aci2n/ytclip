use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// Podman secrets are mounted read-only, but yt-dlp can update its cookie jar.
/// Copy the session into the job's temporary directory instead, preferring the
/// cookies refreshed by earlier jobs: YouTube rejects reused older values.
pub async fn prepare(source: &Path, directory: &Path, state: &Path) -> Result<bool, String> {
    let mut content = read_source(source).await?;
    if !validate(&content)? {
        return Ok(false);
    }
    if let Ok(refreshed) = tokio::fs::read_to_string(state_file(&content, state)).await {
        content = refreshed;
    }
    write_private(&directory.join("cookies.txt"), &content)
        .await
        .map_err(|_| "cannot prepare YouTube cookies")?;
    Ok(true)
}

/// Keep cookies refreshed by a finished job for the next one. Skip jars that
/// YouTube logged out, so they cannot replace the last working session.
pub async fn keep(source: &Path, directory: &Path, state: &Path) -> Result<(), String> {
    let content = read_source(source).await?;
    let jar = tokio::fs::read_to_string(directory.join("cookies.txt"))
        .await
        .map_err(|_| "cannot read refreshed YouTube cookies")?;
    let refreshed = youtube_only(&jar);
    if !validate(&refreshed)? || !logged_in(&refreshed) {
        return Ok(());
    }
    let save = async {
        tokio::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(state)
            .await?;
        let target = state_file(&content, state);
        let temporary = state.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        write_private(&temporary, &refreshed).await?;
        tokio::fs::rename(temporary, &target).await?;
        remove_replaced(state, &target).await
    };
    save.await
        .map_err(|_: std::io::Error| "cannot save refreshed YouTube cookies".into())
}

/// Name the refreshed jar after its uploaded file, so a new upload starts over.
fn state_file(source: &str, state: &Path) -> PathBuf {
    state.join(format!("{:x}.txt", Sha256::digest(source)))
}

async fn remove_replaced(state: &Path, current: &Path) -> std::io::Result<()> {
    let mut entries = tokio::fs::read_dir(state).await?;
    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        if path != current && path.extension().is_some_and(|ext| ext == "txt") {
            tokio::fs::remove_file(path).await?;
        }
    }
    Ok(())
}

async fn write_private(path: &Path, content: &str) -> std::io::Result<()> {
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

async fn read_source(source: &Path) -> Result<String, String> {
    let metadata = tokio::fs::metadata(source)
        .await
        .map_err(|_| "cannot read configured YouTube cookies")?;
    if !metadata.is_file() || metadata.len() > 512_000 {
        return Err("invalid YouTube cookie file size or type".into());
    }
    tokio::fs::read_to_string(source)
        .await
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
    async fn copies_read_only_secret_to_private_writable_job_file() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        let source = dir.join("secret");
        let content =
            "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSESSION\tfixture\n";
        tokio::fs::write(&source, content).await.unwrap();
        tokio::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o400))
            .await
            .unwrap();
        assert!(prepare(&source, &dir, &dir.join("state")).await.unwrap());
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
    async fn refreshed_session_carries_over_until_a_new_upload() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let state = root.join("state");
        let source = root.join("secret");
        let jar = |name: &str, value: &str| {
            format!(
                "# Netscape HTTP Cookie File\n\
                 #HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t{name}\t{value}\n"
            )
        };
        // Run one job: return the cookies it received and store the ones it left.
        let run = async |job: &str, left: &str| {
            let dir = root.join(job);
            tokio::fs::create_dir_all(&dir).await.unwrap();
            assert!(prepare(&source, &dir, &state).await.unwrap());
            let path = dir.join("cookies.txt");
            let received = tokio::fs::read_to_string(&path).await.unwrap();
            tokio::fs::write(&path, left).await.unwrap();
            keep(&source, &dir, &state).await.unwrap();
            received
        };
        tokio::fs::create_dir_all(&root).await.unwrap();
        let uploaded = jar("LOGIN_INFO", "uploaded");
        let refreshed = jar("LOGIN_INFO", "refreshed");
        tokio::fs::write(&source, &uploaded).await.unwrap();

        let other_host = ".googlevideo.com\tTRUE\t/\tTRUE\t0\tOTHER\tfixture\n";
        let left = format!("{refreshed}{other_host}");
        assert_eq!(run("first", &left).await, uploaded);
        // A logged-out jar must not replace the working session.
        assert_eq!(run("second", &jar("OTHER", "x")).await, refreshed);
        assert_eq!(run("third", &refreshed).await, refreshed);

        let replacement = jar("LOGIN_INFO", "replacement");
        tokio::fs::write(&source, &replacement).await.unwrap();
        assert_eq!(run("fourth", &replacement).await, replacement);

        let mut files = tokio::fs::read_dir(&state).await.unwrap();
        let file = files.next_entry().await.unwrap().unwrap();
        let mode = file.metadata().await.unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        assert!(files.next_entry().await.unwrap().is_none());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
