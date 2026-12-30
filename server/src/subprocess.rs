use crate::failure::Failure;
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::watch,
};

/// How to follow a yt-dlp run that downloads `seconds` of media.
pub struct Download<'a> {
    pub seconds: f64,
    /// In percent, once known.
    pub progress: &'a watch::Sender<Option<f64>>,
}

/// Videos with many audio tracks have long lists of formats.
const MAX_OUTPUT: usize = 4 * 1024 * 1024;

/// The rights that a sandboxed program only has where a rule grants them. Leaving
/// out `ioctl-dev` lets this work before Linux 6.10.
const RESTRICTED: &str = "fs:execute,read-file,read-dir,write-file,truncate,\
                          make-reg,make-dir,make-sym,make-sock,make-fifo,make-char,make-block,\
                          remove-file,remove-dir,refer";
const PROGRAMS: &str = "execute,read-file,read-dir";
const READ: &str = "read-file,read-dir";
const DEVICES: &str = "read-file,write-file";
/// Without `truncate`, yt-dlp could not refresh the cookies.
const WORK: &str = "read-file,read-dir,write-file,truncate,make-reg,make-dir,\
                    remove-file,remove-dir,refer";

/// A command that runs `program` with access to its directory and the system's
/// programs only. It has the same user as the server, but can read neither its
/// secrets nor its environment. If the kernel does not support this, the command
/// fails.
fn sandboxed(program: &str, dir: &Path) -> Command {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut rules: Vec<(&str, PathBuf)> = vec![
        (PROGRAMS, "/usr".into()),
        // The image has yt-dlp here.
        (PROGRAMS, "/opt".into()),
        // Certificates and DNS.
        (READ, "/etc".into()),
        // Landlock itself protects other processes there.
        (READ, "/proc".into()),
        (DEVICES, "/dev".into()),
        (WORK, dir.into()),
    ];
    rules.extend(std::env::split_paths(&path).map(|dir| (PROGRAMS, dir)));
    // Fake downloaders are in temporary directories, and leave notes there.
    #[cfg(test)]
    rules.extend([PROGRAMS, WORK].map(|rights| (rights, std::env::temp_dir())));
    let mut command = Command::new("setpriv");
    command.args(["--no-new-privs", "--landlock-access", RESTRICTED]);
    for (rights, path) in rules {
        // It refuses rules for missing paths.
        if path.is_absolute() && path.exists() {
            let mut rule = std::ffi::OsString::from(format!("path-beneath:{rights}:"));
            rule.push(path);
            command.arg("--landlock-rule").arg(rule);
        }
    }
    command
        .arg("--")
        .arg(program)
        .current_dir(dir)
        // Downloaders handle untrusted input: hide secrets such as DATABASE_URL.
        .env_clear()
        .env("PATH", path)
        .env("HOME", dir)
        .env("TMPDIR", dir);
    command
}

/// Kill the whole process group when a job finishes, fails or is dropped.
struct Group(u32);

impl Drop for Group {
    fn drop(&mut self) {
        unsafe {
            libc::kill(-(self.0 as i32), libc::SIGKILL);
        }
    }
}

/// Run a media program in `dir` and return its standard output. Fail if the
/// directory grows beyond four times `limit` bytes. For `authenticated` runs, which
/// handle a YouTube session, failures omit the details.
pub async fn run(
    program: &str,
    args: &[String],
    dir: &Path,
    limit: u64,
    authenticated: bool,
    download: Option<Download<'_>>,
) -> Result<String, Failure> {
    let mut child = sandboxed(program, dir)
        .args(args)
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()?;
    let _group = Group(child.id().unwrap());
    let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut stderr = BufReader::new(child.stderr.take().unwrap()).lines();
    let (mut stdout_open, mut stderr_open) = (true, true);
    let mut output = String::new();
    let mut diagnostics = VecDeque::new();
    let mut reason = None;
    let mut watchdog = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            line = stdout.next_line(), if stdout_open => {
                let Some(line) = line? else {
                    stdout_open = false;
                    continue;
                };
                if output.len() + line.len() > MAX_OUTPUT {
                    return Err(Failure::internal("downloader output too large"));
                }
                output.push_str(&line);
                output.push('\n');
            }
            line = stderr.next_line(), if stderr_open => {
                let Some(line) = line? else {
                    stderr_open = false;
                    continue;
                };
                if let Some(download) = &download {
                    if let Some(progress) = ffmpeg_progress(&line, download.seconds) {
                        download.progress.send_replace(Some(progress));
                        continue;
                    }
                }
                let known = known_reason(&line);
                reason = known.or(reason);
                if !authenticated {
                    remember_diagnostic(&mut diagnostics, &line);
                } else if let Some((known, _)) = known {
                    // yt-dlp can include cookie contents in diagnostic errors.
                    // Log only known error categories for authenticated runs.
                    remember_diagnostic(&mut diagnostics, known);
                } else if line.starts_with("ERROR:") {
                    remember_diagnostic(&mut diagnostics, "yt-dlp error (details omitted)");
                }
            }
            status = child.wait(), if !stdout_open && !stderr_open => {
                let status = status?;
                if status.success() {
                    return Ok(output);
                }
                let mut failure = Failure::internal(format!(
                    "{program} failed ({status}, authenticated={authenticated}): {diagnostics:?}"
                ));
                if let Some((message, alert)) = reason {
                    failure.message = message.into();
                    failure.alert = alert;
                }
                return Err(failure);
            }
            _ = watchdog.tick() => {
                let mut total = 0;
                let mut entries = tokio::fs::read_dir(dir).await?;
                while let Some(entry) = entries.next_entry().await? {
                    // yt-dlp renames and removes files while it runs.
                    total += entry.metadata().await.map_or(0, |metadata| metadata.len());
                }
                if total > limit.saturating_mul(4) {
                    return Err(Failure::internal("temporary storage limit exceeded"));
                }
            }
        }
    }
}

/// Explain common failures with a fixed message for users, and tell whether to
/// alert the administrator.
fn known_reason(line: &str) -> Option<(&'static str, bool)> {
    let line = line.to_ascii_lowercase();
    let has = |texts: &[&str]| texts.iter().any(|text| line.contains(text));
    Some(if has(&["confirm your age", "age-restricted"]) {
        ("This video is age-restricted and cannot be clipped", false)
    } else if has(&[
        "sign in to confirm",
        "cookies are no longer valid",
        "captcha challenge",
    ]) {
        (
            "YouTube is blocking the server. Tell the administrator",
            true,
        )
    } else if has(&["http error 429", "rate-limited by youtube"]) {
        (
            "YouTube is limiting the server's requests. Try again later",
            true,
        )
    } else if has(&["requested format is not available"]) {
        ("This video is not available in the required format", true)
    } else if has(&[
        "not available in your country",
        "not made this video available",
    ]) {
        ("This video is not available in the server's country", false)
    } else if has(&["private video", "video unavailable", "members-only"]) {
        ("This video is private or unavailable", false)
    } else if has(&["http error 403", "403 forbidden"]) {
        ("YouTube refused the download. Try again later", true)
    } else if has(&["timed out"]) {
        ("The connection to YouTube timed out. Try again", true)
    } else {
        return None;
    })
}

// Keep a small diagnostic tail for operator logs. Ignore FFmpeg progress records
// and redact URL tokens, which can contain signed media URLs or credentials.
fn remember_diagnostic(tail: &mut VecDeque<String>, line: &str) {
    if line.is_empty()
        || line.split_once('=').is_some_and(|(key, _)| {
            !key.is_empty()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        })
    {
        return;
    }
    let redacted = line
        .split_whitespace()
        .map(|word| if word.contains("://") { "[URL]" } else { word })
        .collect::<Vec<_>>()
        .join(" ");
    if tail.len() == 16 {
        tail.pop_front();
    }
    tail.push_back(redacted.chars().take(512).collect());
}

// FFmpeg's machine-readable progress reports output time in microseconds.
fn ffmpeg_progress(line: &str, seconds: f64) -> Option<f64> {
    let micros = line.strip_prefix("out_time_us=")?.parse::<i64>().ok()?;
    Some((micros as f64 / 1_000_000.0 / seconds * 100.0).clamp(0.0, 99.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temporary_directory() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn known_reasons_are_fixed_messages() {
        for (line, expected) in [
            ("WARNING: invalid cookie SESSION=private", None),
            (
                "ERROR: Sign in to confirm you're not a bot, cookie private",
                Some((
                    "YouTube is blocking the server. Tell the administrator",
                    true,
                )),
            ),
            (
                "ERROR: Video unavailable. The current session has been rate-limited by YouTube",
                Some((
                    "YouTube is limiting the server's requests. Try again later",
                    true,
                )),
            ),
            (
                "ERROR: Sign in to confirm your age",
                Some(("This video is age-restricted and cannot be clipped", false)),
            ),
        ] {
            assert_eq!(known_reason(line), expected);
        }
    }

    #[test]
    fn diagnostic_tail_is_bounded_and_redacts_urls() {
        let mut tail = VecDeque::new();
        for _ in 0..20 {
            remember_diagnostic(&mut tail, "old warning");
        }
        remember_diagnostic(&mut tail, "out_time_us=1234");
        remember_diagnostic(
            &mut tail,
            "ERROR: HTTP 403 https://example.test/signed-token",
        );
        assert_eq!(tail.len(), 16);
        assert_eq!(tail.back().unwrap(), "ERROR: HTTP 403 [URL]");
        remember_diagnostic(&mut tail, &"x".repeat(1000));
        assert_eq!(tail.back().unwrap().len(), 512);
    }

    #[test]
    fn ffmpeg_progress_uses_output_time() {
        assert_eq!(ffmpeg_progress("out_time_us=500000", 2.0), Some(25.0));
        assert_eq!(ffmpeg_progress("out_time_us=-1000", 2.0), Some(0.0));
        assert_eq!(ffmpeg_progress("out_time_us=3000000", 2.0), Some(99.0));
        assert_eq!(ffmpeg_progress("out_time_us=N/A", 2.0), None);
        assert_eq!(ffmpeg_progress("progress=continue", 2.0), None);
    }

    #[tokio::test]
    async fn ffmpeg_emits_machine_readable_progress() {
        let output = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-progress",
                "pipe:2",
                "-nostats",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=48000:cl=stereo",
                "-t",
                "1",
                "-f",
                "null",
                "-",
            ])
            .output()
            .await
            .unwrap();
        assert!(output.status.success());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr
            .lines()
            .filter_map(|line| ffmpeg_progress(line, 1.0))
            .any(|p| p >= 90.0));
    }

    #[tokio::test]
    async fn failures_explain_known_reasons_and_hide_details() {
        let dir = temporary_directory();
        for (error, message, authenticated) in [
            (
                "private",
                "The server could not create this clip. Try again later",
                true,
            ),
            (
                "HTTP Error 403 private",
                "YouTube refused the download. Try again later",
                true,
            ),
            (
                "HTTP Error 403 private",
                "YouTube refused the download. Try again later",
                false,
            ),
        ] {
            let script = format!("echo 'ERROR: {error} https://example.test/secret' >&2; exit 7");
            let (progress, _) = watch::channel(None);
            let download = Download {
                seconds: 1.,
                progress: &progress,
            };
            let args = ["-c".into(), script];
            let failure = run("/bin/sh", &args, &dir, 100, authenticated, Some(download))
                .await
                .unwrap_err();
            assert_eq!(failure.message, message);
            assert!(failure.alert);
            assert!(failure.detail.contains("exit status: 7"));
            assert!(!failure.detail.contains("secret"));
            assert_eq!(failure.detail.contains("private"), !authenticated);
        }
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn programs_do_not_inherit_the_environment() {
        assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
        let dir = temporary_directory();
        let environment = run("env", &[], &dir, 100, false, None).await.unwrap();
        let mut names: Vec<_> = environment
            .lines()
            .filter_map(|line| Some(line.split_once('=')?.0))
            .collect();
        names.sort();
        assert_eq!(names, ["HOME", "PATH", "TMPDIR"]);
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn programs_only_have_access_to_their_directory() {
        let dir = temporary_directory();
        // The user of the tests can do all of this without the sandbox.
        let outside = concat!(env!("CARGO_MANIFEST_DIR"), "/target");
        for (script, allowed) in [
            ("echo old > file && echo new > file && mv file new", true),
            ("mkdir sub && mv new sub && rm -r sub", true),
            ("cat /etc/passwd && echo > /dev/null", true),
            (
                concat!("cat ", env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"),
                false,
            ),
            (&format!("touch {outside}/sandbox-test"), false),
            (&format!("cat /proc/{}/environ", std::process::id()), false),
        ] {
            let args = ["-c".into(), script.into()];
            let result = run("/bin/sh", &args, &dir, 1000, false, None).await;
            assert_eq!(result.is_ok(), allowed, "{script}: {result:?}");
            if let Err(failure) = result {
                assert!(failure.detail.contains("Permission denied"), "{failure:?}");
            }
        }
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn timeout_kills_process_group() {
        let dir = temporary_directory();
        let args = vec!["-c".into(), "sleep 30 &\necho $! > child.pid\nwait".into()];
        let result = tokio::time::timeout(
            Duration::from_millis(500),
            run("/bin/sh", &args, &dir, 100, false, None),
        )
        .await;
        assert!(result.is_err());
        let pid = tokio::fs::read_to_string(dir.join("child.pid"))
            .await
            .unwrap()
            .trim()
            .parse::<i32>()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let status = tokio::fs::read_to_string(format!("/proc/{pid}/stat"))
            .await
            .unwrap_or_default();
        assert!(status.is_empty() || status.split_whitespace().nth(2) == Some("Z"));
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn watchdog_runs_after_stdout_closes() {
        let dir = temporary_directory();
        let args = vec![
            "-c".into(),
            "exec 1>&-\ndd if=/dev/zero of=large bs=1024 count=1 2>/dev/null\nsleep 30".into(),
        ];
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            run("/bin/sh", &args, &dir, 10, false, None),
        )
        .await;
        tokio::fs::remove_dir_all(dir).await.unwrap();
        assert!(result
            .unwrap()
            .unwrap_err()
            .detail
            .contains("storage limit"));
    }
}
