use sqlx::{PgPool, Row};
use std::{path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};
use uuid::Uuid;
async fn phase(pool: &PgPool, id: Uuid, value: &str) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE jobs SET phase=$2 WHERE id=$1")
        .bind(id)
        .bind(value)
        .execute(pool)
        .await?;
    Ok(())
}
async fn command(
    args: &[String],
    dir: &Path,
    pool: &PgPool,
    id: Uuid,
    limit: u64,
) -> Result<String, String> {
    let mut cmd = Command::new("yt-dlp");
    cmd.args(args)
        .current_dir(dir)
        .kill_on_drop(true)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id().unwrap();
    struct Group(u32);
    impl Drop for Group {
        fn drop(&mut self) {
            unsafe {
                libc::kill(-(self.0 as i32), libc::SIGKILL);
            }
        }
    }
    let _group = Group(pid);
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut output = String::new();
    loop {
        tokio::select! {
            line=lines.next_line()=>match line.map_err(|e|e.to_string())? {
                Some(line)=>{
                    if output.len()+line.len()>1024*1024{return Err("downloader output too large".into());}
                    if let Some(raw)=line.strip_prefix("PROGRESS ") {if let Ok(v)=serde_json::from_str::<serde_json::Value>(raw){let pct=v["_percent_str"].as_str().and_then(|s|s.trim().trim_end_matches('%').parse::<f64>().ok());sqlx::query("UPDATE jobs SET progress=$2 WHERE id=$1").bind(id).bind(pct).execute(pool).await.map_err(|e|e.to_string())?;}}
                    else{output.push_str(&line);output.push('\n');}
                },None=>break
            },
            _=tokio::time::sleep(Duration::from_secs(1))=>{
                let mut total=0;let mut entries=tokio::fs::read_dir(dir).await.map_err(|e|e.to_string())?;
                while let Some(e)=entries.next_entry().await.map_err(|e|e.to_string())?{total+=e.metadata().await.map_err(|e|e.to_string())?.len();}
                if total>limit.saturating_mul(4){return Err("temporary storage limit exceeded".into());}
            }
        }
    }
    if !child.wait().await.map_err(|e| e.to_string())?.success() {
        return Err("yt-dlp failed; source may be unavailable or rate limited".into());
    }
    Ok(output)
}
async fn process(pool: &PgPool, row: &sqlx::postgres::PgRow, dir: &Path) -> Result<(), String> {
    let id: Uuid = row.get("id");
    let url: String = row.get("url");
    let limit = super::number("MAX_CLIP_BYTES", 100_000_000);
    let common = vec![
        "--ignore-config".into(),
        "--no-playlist".into(),
        "--no-remote-components".into(),
        "--js-runtimes".into(),
        "node".into(),
    ];
    phase(pool, id, "extracting")
        .await
        .map_err(|e| e.to_string())?;
    let mut args = common.clone();
    args.extend([
        "--dump-single-json".into(),
        "--skip-download".into(),
        url.clone(),
    ]);
    let meta = command(&args, dir, pool, id, limit).await?;
    let meta: serde_json::Value =
        serde_json::from_str(&meta).map_err(|_| "invalid source metadata")?;
    let end = row.get::<i64, _>("end_ms") as f64 / 1000.;
    if meta["is_live"] == true || meta["duration"].as_f64().is_none_or(|d| end > d) {
        return Err("source must be finite and contain requested range".into());
    }
    phase(pool, id, "downloading")
        .await
        .map_err(|e| e.to_string())?;
    let audio = row.get::<String, _>("mode") == "audio";
    let ext = if audio { "opus" } else { "webm" };
    let mut args = common;
    args.extend([
        "--newline".into(),
        "--progress".into(),
        "--progress-delta".into(),
        "1".into(),
        "--progress-template".into(),
        "download:PROGRESS %(progress)j".into(),
        "--download-sections".into(),
        format!("*{}-{end}", row.get::<i64, _>("start_ms") as f64 / 1000.),
        "-f".into(),
        if audio {
            "bestaudio[acodec=opus]"
        } else {
            "bestvideo[vcodec^=vp9]+bestaudio[acodec=opus]/best[vcodec^=vp9][acodec=opus]"
        }
        .into(),
        "-o".into(),
        format!("clip.{ext}"),
    ]);
    if audio {
        args.extend(["-x".into(), "--audio-format".into(), "opus".into()]);
    } else {
        args.extend(["--merge-output-format".into(), "webm".into()]);
    }
    if row.get::<bool, _>("precise") {
        args.push("--force-keyframes-at-cuts".into());
    }
    args.push(url);
    command(&args, dir, pool, id, limit).await?;
    phase(pool, id, "storing")
        .await
        .map_err(|e| e.to_string())?;
    let path = dir.join(format!("clip.{ext}"));
    let size = tokio::fs::metadata(&path)
        .await
        .map_err(|e| e.to_string())?
        .len();
    if size == 0 || size > limit {
        return Err("clip exceeds size limit or is empty".into());
    }
    let bytes = tokio::fs::read(path).await.map_err(|e| e.to_string())?;
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    sqlx::query("INSERT INTO clips(job_id,content) VALUES ($1,$2)")
        .bind(id)
        .bind(bytes)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query("UPDATE jobs SET state='completed',phase='completed',progress=100,finished_at=now(),expires_at=now()+interval '7 days' WHERE id=$1").bind(id).execute(&mut *tx).await.map_err(|e|e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}
pub async fn run(pool: PgPool) {
    if let Err(e) = run_inner(pool).await {
        tracing::error!(error=%e,"worker stopped");
    }
}
async fn run_inner(pool: PgPool) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut lock = pool.acquire().await?;
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(789631)")
        .fetch_one(&mut *lock)
        .await?;
    if !acquired {
        return Err("another server worker is active".into());
    }
    sqlx::query("UPDATE jobs SET state='failed',phase='failed',error='server restarted during processing',finished_at=now(),expires_at=now()+interval '7 days' WHERE state='running'").execute(&pool).await?;
    let base = std::env::temp_dir().join("ytclip-jobs");
    if base.exists() {
        tokio::fs::remove_dir_all(&base).await?;
    }
    tokio::fs::create_dir_all(&base).await?;
    let concurrency = super::number("ACTIVE_DOWNLOADS", 1);
    assert!(concurrency > 0);
    let mut tasks = tokio::task::JoinSet::new();
    let mut gc = tokio::time::interval(Duration::from_secs(3600));
    loop {
        tokio::select! {_=gc.tick()=>{sqlx::query("DELETE FROM jobs WHERE expires_at<=now()").execute(&pool).await?;},_=tokio::time::sleep(Duration::from_millis(500))=>{}}
        while tasks.try_join_next().is_some() {}
        if tasks.len() >= concurrency as usize {
            continue;
        }
        let row=sqlx::query("UPDATE jobs SET state='running',phase='extracting' WHERE id=(SELECT id FROM jobs WHERE state='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *").fetch_optional(&pool).await?;
        if let Some(row) = row {
            let pool = pool.clone();
            let id: Uuid = row.get("id");
            let dir = base.join(id.to_string());
            tasks.spawn(async move{
            let result=async{tokio::fs::create_dir(&dir).await.map_err(|e|e.to_string())?;tokio::time::timeout(Duration::from_secs(super::number("JOB_TIMEOUT_SECONDS",900)),process(&pool,&row,&dir)).await.map_err(|_|"job timed out".to_string())?}.await;
            if let Err(e)=result{let _=sqlx::query("UPDATE jobs SET state='failed',phase='failed',error=$2,finished_at=now(),expires_at=now()+interval '7 days' WHERE id=$1").bind(id).bind(e).execute(&pool).await;}
            let _=tokio::fs::remove_dir_all(dir).await;
        });
        }
    }
}
