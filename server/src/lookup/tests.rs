use super::*;
use crate::metrics::Noop;
use std::os::unix::fs::PermissionsExt;

const URL: &str = "https://www.youtube.com/watch?v=abcdefghijk";

/// Lookups with a fake downloader that records each run in `runs`.
fn setup(script: &str, config: Config) -> (Lookups, PathBuf) {
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::create_dir(&root).unwrap();
    let program = root.join("downloader");
    let runs = root.join("runs");
    let script = format!("#!/bin/sh\necho run >> '{}'\n{script}\n", runs.display());
    std::fs::write(&program, script).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let program = program.to_string_lossy().into_owned();
    let lookups = Lookups::new(
        program,
        root.join("lookups"),
        Arc::new(config),
        Arc::new(Noop),
    );
    (lookups, root)
}

fn runs(root: &Path) -> usize {
    let runs = std::fs::read_to_string(root.join("runs"));
    runs.map_or(0, |runs| runs.lines().count())
}

#[tokio::test]
async fn results_are_shared_and_replaceable() {
    let (lookups, root) = setup("sleep 0.2; echo info", Config::default());
    let account = Uuid::new_v4();
    assert!(lookups.saved(URL).await.is_none());
    assert!(lookups.prepare(account, URL));
    assert!(lookups.prepare(account, URL));
    // This waits for the unfinished lookup.
    let info = lookups.saved(URL).await.unwrap();
    assert_eq!(info.json, "info\n");
    assert!(!info.authenticated);
    assert!(lookups.saved(URL).await.is_some());
    assert_eq!(runs(&root), 1);
    lookups.fresh(URL, Uuid::nil()).await.unwrap();
    assert_eq!(runs(&root), 2);
    assert_eq!(std::fs::read_dir(root.join("lookups")).unwrap().count(), 0);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn failures_are_not_kept() {
    let (lookups, root) = setup("echo 'ERROR: Private video' >&2; exit 1", Config::default());
    assert!(lookups.prepare(Uuid::new_v4(), URL));
    assert!(lookups.saved(URL).await.is_none());
    let failure = lookups.fresh(URL, Uuid::nil()).await.err().unwrap();
    assert_eq!(failure.reason, Reason::Unavailable);
    assert_eq!(runs(&root), 2);
    std::fs::remove_dir_all(root).unwrap();
}

/// Marked results are restricted to public videos when they are downloaded.
#[tokio::test]
async fn lookups_with_a_session_are_marked_and_refresh_it() {
    let source = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let cookies = |value: &str| {
        format!(
            "# Netscape HTTP Cookie File\n\
             .youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\t{value}\n"
        )
    };
    std::fs::write(&source, cookies("old")).unwrap();
    let config = Config {
        youtube_cookies: Some(source.clone()),
        ..Config::default()
    };
    let (lookups, root) = setup("sed -i s/old/new/ cookies.txt; echo info", config);
    assert!(lookups.fresh(URL, Uuid::nil()).await.unwrap().authenticated);
    assert_eq!(std::fs::read_to_string(&source).unwrap(), cookies("new"));
    std::fs::remove_file(source).unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn advance_lookups_are_limited() {
    let config = Config {
        account_lookups_per_hour: 2,
        ..Config::default()
    };
    let (lookups, root) = setup("sleep 0.1", config);
    let [first, second] = [(); 2].map(|_| Uuid::new_v4());
    assert!(lookups.prepare(first, "a"));
    assert!(!lookups.prepare(second, "b"), "another is unfinished");
    lookups.saved("a").await.unwrap();
    assert!(lookups.prepare(first, "b"));
    lookups.saved("b").await.unwrap();
    // A video that is already known costs nothing.
    assert!(lookups.prepare(first, "a"));
    assert!(!lookups.prepare(first, "c"), "too many in an hour");
    assert!(lookups.prepare(second, "c"));
    lookups.saved("c").await.unwrap();
    assert_eq!(runs(&root), 3);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn shutdown_ends_detached_lookups() {
    let (lookups, root) = setup("exec sleep 30", Config::default());
    let account = Uuid::new_v4();
    assert!(lookups.prepare(account, URL));
    tokio::time::timeout(Duration::from_secs(3), async {
        while runs(&root) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        lookups.stop();
        assert!(lookups.saved(URL).await.is_none());
        assert!(!lookups.prepare(account, "another"));
    })
    .await
    .unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn info_never_lets_the_downloader_look_up_again() {
    assert!(!FIELDS.contains("webpage_url"));
    assert!(!arguments(URL, false).contains(&"--cookies".into()));
    assert!(arguments(URL, true).contains(&"--cookies".into()));
}
