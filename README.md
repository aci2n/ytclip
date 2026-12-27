# ytclip

A small YouTube clip service with a Firefox-first Tampermonkey client. Create video (VP9/Opus WebM) or audio-only (Ogg Opus) clips. Fast cuts may land on adjacent keyframes; precise cuts re-encode and take longer. Only public finite videos with compatible source streams are supported. An optional server-managed YouTube session can be configured with a cookie file.

Creation requires an API key. Status and clip URLs are public bearer links with random UUID v4 identifiers: anyone you give the URL can use it until expiry. There is no job listing. Completed clips expire seven days after completion; failed jobs expire seven days after failure. An hourly in-process collector removes expired rows and clip bytes; expired links stop working immediately. Revoking a creation key does not revoke existing share links.

## Development

Install stable Rust, Node.js 22+, PostgreSQL 18 through Podman, FFmpeg (including FFprobe, VP9 and Opus support), and yt-dlp with its default dependencies and a supported JavaScript runtime. The server explicitly enables Node for yt-dlp. Pin deployed yt-dlp via the server/Containerfile build argument and rebuild when updating it; runtime remote component downloads are disabled.

```
make build
make test
make check
make test-db
make clean
```

`make clean` deletes `server/target/` and `client/dist/`, preserving source and downloaded dependency caches.

`make test` runs Rust and Node unit tests, including a generated black video with silent audio; it does not contact YouTube. `make test-db` starts a disposable Podman PostgreSQL container and runs the ignored database/API tests against a separately created database, cleaning up after success or failure. No browser E2E tests are used. `cargo test --manifest-path server/Cargo.toml -- --ignored` can also use an explicitly provided `TEST_DATABASE_URL` with database creation privileges. Ordinary server credentials do not need those privileges.

Create a development database, export `DATABASE_URL`, then run:

```
make run RUN_ARGS='key issue personal'
make run
```

Startup and key commands apply SQLx migrations. Save the displayed key: only its SHA-256 digest is stored. Keys are random 244-bit values; UUID job identifiers have 122 random bits. Revoke a key using its displayed ID:

```
make run RUN_ARGS='key revoke KEY_UUID'
```

Install `client/dist/ytclip.user.js` in Tampermonkey. On YouTube, use **Clip this video** from the Tampermonkey menu. Use **Configure clip server and API key** in the Tampermonkey menu first; credentials stay in userscript storage and native dialogs, outside the YouTube page DOM. Enter end time, select video/audio and optionally precise cutting. Start time defaults to playback position. Times accept only `MM:SS` or `HH:MM:SS` with two digits per field. Use the capture buttons to set either boundary from current playback. The form remembers settings and the latest submitted job. Use **Open clip** to view the media in a new browser tab or **Copy share link** to share the same URL independently of your API key. The browser media viewer provides saving controls. Tampermonkey may request connection permission. Chrome uses the same APIs but is not browser-tested.

## HTTP API

- `POST /api/jobs`: `Authorization: Bearer KEY`, JSON `{ "url": "https://youtu.be/VIDEO_ID", "start_ms": 1000, "end_ms": 11000, "mode": "video", "precise": false }`. Returns `202` with `id` and `status_url`.
- `GET /api/jobs/{id}`: public state, phase, nullable percentage, timestamps, error and completed download URL. Source URL and key details are not exposed.
- `GET /api/jobs/{id}/clip`: public inline media with a suggested filename, `Accept-Ranges: bytes`; supports a single closed, open-ended, or suffix byte range (`206`), and `416` for unsatisfiable/multiple ranges. Responses read PostgreSQL in at most 1 MiB chunks and keep a download slot until the body is released.
- `GET /healthz` and `GET /readyz`: liveness and PostgreSQL readiness.

Errors: `400` for invalid ranges/source input; `401` for missing, invalid or revoked creation keys; `404` for missing/expired IDs; `409` for clips not ready; `429` for creation quota/capacity limits or full download slots. Creation quota responses include `Retry-After: 60`, or `Retry-After: 1` when all four admission slots are busy. Retrying can still fail until a rolling quota window clears. Malformed JSON follows Axum's standard rejection responses.

Jobs progress through queued/running/completed/failed; phases distinguish extraction, downloading, verification and storage. Each job uses one yt-dlp invocation with a duration/live-source filter before downloading. FFmpeg section downloads report progress from processed media time. Extraction and other operations may report an unknown percentage. Queue entries survive restart; interrupted running jobs fail and can be resubmitted. A worker/database failure terminates the server so the service manager can restart it. Only one server instance is supported; a PostgreSQL advisory lock prevents duplicate workers.

## Configuration

All numeric settings must be positive and have startup validation. Limits apply to requested duration; keyframe cuts can differ slightly in actual length. Daily quotas count requested duration for accepted jobs, including failed jobs, using a rolling 24-hour window. Each admitted job reserves one maximum-size clip against global storage capacity until it finishes or fails.

| Variable | Default |
|---|---:|
| `LISTEN_ADDR` | `127.0.0.1:8080` (`0.0.0.0:8080` in image) |
| `DATABASE_URL` / `DATABASE_URL_FILE` | required; file takes precedence |
| `ACTIVE_DOWNLOADS` | 1 |
| `MAX_CLIP_SECONDS` | 120 |
| `MAX_CLIP_BYTES` | 100000000 |
| `JOB_TIMEOUT_SECONDS` | 900 |
| `MAX_DOWNLOADS` | 4 |
| `KEY_JOBS_PER_MINUTE` | 5 |
| `KEY_PENDING_JOBS` | 20 |
| `KEY_DAILY_SECONDS` | 1800 |
| `MAX_PENDING_JOBS` | 100 |
| `MAX_STORAGE_BYTES` | 10000000000 |
| `RUST_LOG` | tracing filter |
| `YOUTUBE_COOKIES_FILE` | optional YouTube-only Netscape cookie file |

At most four submissions can authenticate or enter admission concurrently. Valid keys are checked before the global admission lock, then rechecked under a row lock in the serialized quota transaction. yt-dlp limits socket waits to 20 seconds, retries to two, and pauses one second between extraction requests. FFmpeg uses a 20-second network timeout, two codec threads, and an emergency output size cap 1 MB above the accepted clip limit. Final size and media checks remain authoritative. Temporary job storage is watched once per second with a four-times-output-size bound; container tmpfs is a further hard bound. Job timeouts kill the yt-dlp/FFmpeg process group. Public downloads abort after 30 seconds of stalled socket writes or when the next chunk exceeds the 15-minute response deadline. Configure additional request limits at your HTTPS reverse proxy as needed.

## Image build and push

`make container` builds `localhost/ytclip:latest`; override `IMAGE` and `TAG` as needed.
`make push HOST=i2n@i2nvps` builds the image and transfers it through SSH into the
remote user's Podman image store. It does not restart or provision services.

Quadlets, PostgreSQL initialization, Caddy routing, secrets and pyinfra provisioning
are maintained separately in `~/src/i2nfra`; see its `YTCLIP.md`. Application and
database configuration follow the existing i2nclip separation. No production deploy
is performed by this repository's build/push targets.

## Debugging deployed jobs

Run `make dump-logs` (optionally `HOST=i2n@i2nvps LOG_LINES=500`) after reproducing a failure. It saves recent service journal and container logs, along with media tool versions, in ignored `server/logs/` files. Failed subprocesses log their exit status and job ID at warning level. Unauthenticated jobs include a bounded, URL-redacted stderr excerpt. Authenticated jobs log only safe error categories to avoid revealing cookie values. Public job status reports the failing stage and subprocess exit status. Collect these diagnostics after updating the server image and reproducing the error.

## Optional YouTube session

The server accepts a YouTube-only Netscape cookies file via `YOUTUBE_COOKIES_FILE`. A file containing only the Netscape header keeps downloads unauthenticated. A nonempty session is copied to a private writable file in each job's temporary directory because yt-dlp can update its cookie jar. Authenticated jobs must explicitly resolve to publicly available videos. The local cookie copy is removed with the job's temporary files. The userscript never receives the account credentials.

Use a dedicated account and export only cookies for `youtube.com` in Netscape format using the [yt-dlp cookie guidance](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies). Store the file outside the repositories with permissions `600`. Upload or rotate the session from this repository with `make ytclip-cookies COOKIE_FILE=/path/to/youtube-cookies.txt`. Initial secret provisioning and the Quadlet are documented in `~/src/i2nfra/YTCLIP.md`. Replacing the mounted Podman secret requires recreating the service container.
