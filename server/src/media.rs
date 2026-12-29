use crate::{failure::Failure, subprocess};
use std::path::{Path, PathBuf};

// H.264 and AAC play on most devices.
pub const SELECTOR: &str = "bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]";
pub const SOURCE_FILE: &str = "clip.mkv";
pub const CONTENT_TYPE: &str = "video/mp4";

pub async fn probe(path: &Path, limit: u64) -> Result<serde_json::Value, Failure> {
    let args = [
        "-v".into(),
        "error".into(),
        "-show_format".into(),
        "-show_streams".into(),
        "-of".into(),
        "json".into(),
        path.to_string_lossy().into_owned(),
    ];
    let dir = path.parent().unwrap();
    let output = subprocess::run("ffprobe", &args, dir, limit, false, None).await?;
    serde_json::from_str(&output).map_err(|_| Failure::internal("invalid media probe"))
}

fn media_duration(probe: &serde_json::Value) -> Result<f64, Failure> {
    probe["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .ok_or_else(|| Failure::internal("missing media duration"))
}

/// Sections start several seconds early, at source segment and keyframe
/// boundaries, but end on time. Cut the start without re-encoding: an MP4 edit
/// list hides frames before it.
pub async fn trim(source: &Path, duration: f64, limit: u64) -> Result<PathBuf, Failure> {
    let probe = probe(source, limit).await?;
    let start = (media_duration(&probe)? - duration).max(0.).to_string();
    let output = source.with_file_name("trimmed.mp4");
    let input = source.to_string_lossy();
    // Video can begin long after audio, so probe far enough to identify it.
    let args = [
        "-v",
        "error",
        "-nostdin",
        "-y",
        "-analyzeduration",
        "60M",
        "-probesize",
        "100M",
        "-ss",
        &start,
        "-i",
        &input,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
    ];
    let mut args: Vec<String> = args.into_iter().map(Into::into).collect();
    args.push(output.to_string_lossy().into_owned());
    let dir = source.parent().unwrap();
    subprocess::run("ffmpeg", &args, dir, limit, false, None).await?;
    Ok(output)
}

/// Save the first visible frame as a JPEG for link previews.
pub async fn thumbnail(clip: &Path, limit: u64) -> Result<Vec<u8>, Failure> {
    let output = clip.with_file_name("thumbnail.jpg");
    let args = [
        "-v",
        "error",
        "-nostdin",
        "-y",
        "-threads",
        "2",
        "-i",
        &clip.to_string_lossy(),
        "-frames:v",
        "1",
        "-vf",
        "scale=w='min(1280,iw)':h=-2",
        "-q:v",
        "4",
        &output.to_string_lossy(),
    ]
    .map(String::from);
    subprocess::run("ffmpeg", &args, clip.parent().unwrap(), limit, false, None).await?;
    Ok(tokio::fs::read(output).await?)
}

pub fn verify(probe: &serde_json::Value, expected: f64, at_end: bool) -> Result<(), Failure> {
    let streams = probe["streams"]
        .as_array()
        .ok_or_else(|| Failure::internal("missing media streams"))?;
    let codec = |kind| {
        streams
            .iter()
            .find(|stream| stream["codec_type"] == kind)
            .and_then(|stream| stream["codec_name"].as_str())
    };
    let container = probe["format"]["format_name"].as_str().unwrap_or("");
    let duration = media_duration(probe)?;
    let shortfall = if at_end {
        (expected / 2.).min(1.)
    } else {
        0.25
    };
    if codec("audio") != Some("aac")
        || codec("video") != Some("h264")
        || !container.contains("mp4")
        || !duration.is_finite()
        || duration <= 0.
        || duration - expected > 0.25
        || expected - duration > shortfall
    {
        return Err(Failure::internal(
            "unexpected output codec, container, or duration",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_validation() {
        let verify = |probe: &str, expected, at_end| {
            verify(&serde_json::from_str(probe).unwrap(), expected, at_end)
        };
        let probe = r#"{
            "streams": [
                {"codec_type": "audio", "codec_name": "aac"},
                {"codec_type": "video", "codec_name": "h264"}
            ],
            "format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "2.05"}
        }"#;
        assert!(verify(probe, 2., false).is_ok());
        // Only a clip reaching the end of the source may be shorter.
        assert!(verify(probe, 3., false).is_err());
        assert!(verify(probe, 3., true).is_ok());
        assert!(verify(probe, 3.1, true).is_err());
        assert!(verify(&probe.replace("2.05", "0.05"), 1., true).is_err());
        assert!(verify(probe, 1.7, false).is_err());
        assert!(verify(&probe.replace("h264", "vp9"), 2., false).is_err());
        assert!(verify(probe, 10., false).is_err());
    }

    #[tokio::test]
    async fn trimming_starts_exactly_without_encoding() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        // Audio leads by one second. The only keyframe is black; the picture
        // turns white two seconds later, exactly where the clip should start.
        let source = dir.join("source.mkv");
        let status = tokio::process::Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg("anullsrc=r=48000:cl=stereo:d=4")
            .args(["-itsoffset", "1", "-f", "lavfi", "-i"])
            .arg("color=c=black:s=64x64:r=10:d=3,drawbox=c=white:t=fill:enable='gte(t,2)'")
            .args(["-map", "0", "-map", "1", "-c:a", "aac"])
            .args(["-c:v", "libx264", "-g", "100"])
            .arg(&source)
            .status()
            .await
            .expect("FFmpeg required for media unit test");
        assert!(status.success());
        let clip = trim(&source, 1., 1_000_000).await.unwrap();
        let probe = probe(&clip, 1_000_000).await.unwrap();
        assert!(verify(&probe, 1., false).is_ok(), "{probe}");
        let image = thumbnail(&clip, 1_000_000).await.unwrap();
        assert!(image.starts_with(&[0xff, 0xd8]), "not a JPEG");
        let frame = tokio::process::Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&clip)
            .args(["-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
            .output()
            .await
            .unwrap();
        assert!(
            frame.stdout[0] > 200,
            "clip starts before the requested time"
        );
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
}
