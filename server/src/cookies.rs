use std::path::Path;
use tokio::io::AsyncWriteExt;

/// Podman secrets are mounted read-only, but yt-dlp can update its cookie jar.
/// Copy the configured session into the job's temporary directory instead.
pub async fn prepare(source: &Path, directory: &Path) -> Result<bool, String> {
    let metadata = tokio::fs::metadata(source)
        .await
        .map_err(|_| "cannot read configured YouTube cookies")?;
    if !metadata.is_file() || metadata.len() > 512_000 {
        return Err("invalid YouTube cookie file size or type".into());
    }
    let content = tokio::fs::read_to_string(source)
        .await
        .map_err(|_| "cannot read configured YouTube cookies")?;
    if !validate(&content)? {
        return Ok(false);
    }

    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(directory.join("cookies.txt"))
        .await
        .map_err(|_| "cannot prepare YouTube cookies")?;
    file.write_all(content.as_bytes())
        .await
        .map_err(|_| "cannot prepare YouTube cookies")?;
    Ok(true)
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
        let domain = fields[0].trim_start_matches('.');
        if domain != "youtube.com" && !domain.ends_with(".youtube.com") {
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
        assert!(prepare(&source, &dir).await.unwrap());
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
}
