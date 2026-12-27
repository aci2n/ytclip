use crate::{failure::Failure, subprocess};
use std::path::{Path, PathBuf};

/// How one clip type is downloaded, stored and served.
pub struct Format {
    pub mode: &'static str,
    /// yt-dlp format selector and options that determine the downloaded file.
    pub selector: &'static str,
    pub conversion: &'static [&'static str],
    pub source_file: &'static str,
    pub extension: &'static str,
    pub content_type: &'static str,
    container: &'static str,
    video_codec: Option<&'static str>,
    audio_codec: &'static str,
}

static FORMATS: [Format; 3] = [
    Format {
        mode: "video",
        selector: "bestvideo[vcodec^=vp9]+bestaudio[acodec=opus]/best[vcodec^=vp9][acodec=opus]",
        conversion: &["--merge-output-format", "webm"],
        source_file: "clip.webm",
        extension: "mp4",
        content_type: "video/mp4",
        container: "mp4",
        video_codec: Some("vp9"),
        audio_codec: "opus",
    },
    Format {
        mode: "compatible",
        selector: "bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]",
        conversion: &["--merge-output-format", "mkv"],
        source_file: "clip.mkv",
        extension: "mp4",
        content_type: "video/mp4",
        container: "mp4",
        video_codec: Some("h264"),
        audio_codec: "aac",
    },
    Format {
        mode: "audio",
        selector: "bestaudio[acodec=opus]",
        conversion: &["-x", "--audio-format", "opus"],
        source_file: "clip.opus",
        extension: "opus",
        content_type: "audio/ogg",
        container: "ogg",
        video_codec: None,
        audio_codec: "opus",
    },
];

impl Format {
    pub fn find(mode: &str) -> Option<&'static Self> {
        FORMATS.iter().find(|format| format.mode == mode)
    }

    /// The format of a row from the jobs table.
    pub fn of(row: &sqlx::postgres::PgRow) -> &'static Self {
        Self::find(sqlx::Row::get(row, "mode")).expect("mode allowed by the database")
    }

    pub fn clip_file(&self) -> String {
        format!("clip.{}", self.extension)
    }

    pub fn clip_url(&self, id: uuid::Uuid) -> String {
        format!("/c/{id}/{}", self.clip_file())
    }

    pub fn is_audio(&self) -> bool {
        self.video_codec.is_none()
    }
}

/// YouTube throttles long plain requests, which FFmpeg 8.1 and later can split.
pub async fn supports_request_size() -> bool {
    tokio::process::Command::new("ffmpeg")
        .args(["-v", "error", "-h", "protocol=http"])
        .output()
        .await
        .is_ok_and(|help| String::from_utf8_lossy(&help.stdout).contains("-request_size"))
}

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
    let output = subprocess::run("ffprobe", &args, dir, limit, None).await?;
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
/// list hides frames before it, and audio packets can simply be dropped.
pub async fn trim(
    source: &Path,
    format: &Format,
    duration: f64,
    limit: u64,
) -> Result<PathBuf, Failure> {
    let probe = probe(source, limit).await?;
    let start = (media_duration(&probe)? - duration).max(0.).to_string();
    let output = source.with_file_name(format!("trimmed.{}", format.extension));
    let input = source.to_string_lossy();
    let mut args = vec!["-v", "error", "-nostdin", "-y"];
    if format.is_audio() {
        args.extend(["-i", &input, "-ss", &start, "-c", "copy"]);
    } else {
        // Video can begin long after audio, so probe far enough to identify it.
        args.extend(["-analyzeduration", "60M", "-probesize", "100M"]);
        args.extend(["-ss", &start, "-i", &input, "-c", "copy"]);
        args.extend(["-strict", "experimental", "-movflags", "+faststart"]);
    }
    let mut args: Vec<String> = args.into_iter().map(Into::into).collect();
    args.push(output.to_string_lossy().into_owned());
    let dir = source.parent().unwrap();
    subprocess::run("ffmpeg", &args, dir, limit, None).await?;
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
    subprocess::run("ffmpeg", &args, clip.parent().unwrap(), limit, None).await?;
    Ok(tokio::fs::read(output).await?)
}

pub fn verify(
    probe: &serde_json::Value,
    format: &Format,
    expected: f64,
    at_end: bool,
) -> Result<(), Failure> {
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
    if codec("audio") != Some(format.audio_codec)
        || codec("video") != format.video_codec
        || !container.contains(format.container)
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
        let verify = |probe: &str, mode, expected, at_end| {
            verify(
                &serde_json::from_str(probe).unwrap(),
                Format::find(mode).unwrap(),
                expected,
                at_end,
            )
        };
        let probe = r#"{
            "streams": [
                {"codec_type": "audio", "codec_name": "opus"},
                {"codec_type": "video", "codec_name": "vp9"}
            ],
            "format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "2.05"}
        }"#;
        assert!(verify(probe, "video", 2., false).is_ok());
        // Only a clip reaching the end of the source may be shorter.
        assert!(verify(probe, "video", 3., false).is_err());
        assert!(verify(probe, "video", 3., true).is_ok());
        assert!(verify(probe, "video", 3.1, true).is_err());
        assert!(verify(&probe.replace("2.05", "0.05"), "video", 1., true).is_err());
        assert!(verify(probe, "video", 1.7, false).is_err());
        assert!(verify(probe, "audio", 2., false).is_err());
        assert!(verify(&probe.replace("vp9", "h264"), "video", 2., false).is_err());
        assert!(verify(probe, "video", 10., false).is_err());
    }

    #[tokio::test]
    async fn trimming_starts_exactly_without_encoding() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        // Audio leads by one second. The only keyframe is black; the picture
        // turns white two seconds later, exactly where the clip should start.
        let source = dir.join("source.webm");
        let status = tokio::process::Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg("anullsrc=r=48000:cl=stereo:d=4")
            .args(["-itsoffset", "1", "-f", "lavfi", "-i"])
            .arg("color=c=black:s=64x64:r=10:d=3,drawbox=c=white:t=fill:enable='gte(t,2)'")
            .args(["-map", "0", "-map", "1", "-c:a", "libopus"])
            .args(["-c:v", "libvpx-vp9", "-g", "100"])
            .arg(&source)
            .status()
            .await
            .expect("FFmpeg required for media unit test");
        assert!(status.success());
        let encode = |name: &str, codecs: &'static [&'static str]| {
            let output = dir.join(name);
            let mut command = tokio::process::Command::new("ffmpeg");
            command.args(["-v", "error", "-i"]).arg(&source);
            command.args(codecs).arg(&output);
            async move {
                assert!(command.status().await.unwrap().success());
                output
            }
        };
        let audio = encode("source.opus", &["-vn", "-c", "copy"]).await;
        let h264 = ["-c:v", "libx264", "-g", "100", "-c:a", "aac"].as_slice();
        let compatible = encode("source.mkv", h264).await;
        for (path, mode) in [
            (&audio, "audio"),
            (&compatible, "compatible"),
            (&source, "video"),
        ] {
            let format = Format::find(mode).unwrap();
            let clip = trim(path, format, 1., 1_000_000).await.unwrap();
            let probe = probe(&clip, 1_000_000).await.unwrap();
            assert!(verify(&probe, format, 1., false).is_ok(), "{probe}");
            if format.is_audio() {
                continue;
            }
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
        }
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
}
