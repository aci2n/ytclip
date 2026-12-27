# ytclip

A small YouTube clip service with a Firefox-first Tampermonkey client. Create video (VP9/Opus WebM) or audio-only (Ogg Opus) clips. Fast cuts may land on adjacent keyframes; precise cuts re-encode and take longer. Only public finite videos with compatible source streams are supported; there is no cookie/account integration.

Creation requires an API key. Status and clip URLs are public bearer links with random UUID v4 identifiers: anyone you give the URL can use it until expiry. There is no job listing. Completed clips expire seven days after completion; failed jobs expire seven days after failure. An hourly in-process collector removes expired rows and clip bytes; expired links stop working immediately. Revoking a creation key does not revoke existing share links.

## Development

Install stable Rust, Node.js 22+, PostgreSQL 18 through Podman, FFmpeg (including FFprobe, VP9 and Opus support), and yt-dlp with its default dependencies and a supported JavaScript runtime. The server explicitly enables Node for yt-dlp. Pin deployed yt-dlp via the Containerfile build argument and rebuild when updating it; runtime remote component downloads are disabled.

```
make build
make test
make check
make test-db
```

`make test` runs Rust and Node unit tests, including a generated black video with silent audio; it does not contact YouTube. `make test-db` starts a disposable Podman PostgreSQL container and runs the ignored database/API tests against a separately created database, cleaning up after success or failure. No browser E2E tests are used. `cargo test -- --ignored` can also use an explicitly provided `TEST_DATABASE_URL` with database creation privileges. Ordinary server credentials do not need those privileges.

Create a development database, export `DATABASE_URL`, then run:

```
cargo run -- key issue personal
make run
```

Startup and key commands apply SQLx migrations. Save the displayed key: only its SHA-256 digest is stored. Keys are random 244-bit values; UUID job identifiers have 122 random bits. Revoke a key using its displayed ID:

```
cargo run -- key revoke KEY_UUID
```

Install `client/dist/ytclip.user.js` in Tampermonkey. On YouTube, use **Clip this video** from the Tampermonkey menu. Set your server URL and API key, enter end time, select video/audio and optionally precise cutting. Start time defaults to playback position. Times accept seconds or `HH:MM:SS.sss`. The form remembers settings and the latest submitted job. Use Download once completed; the resulting URL can be shared independently of your API key. Tampermonkey may request connection/download permission. Chrome uses the same APIs but is not browser-tested.

## HTTP API

- `POST /api/jobs`: `Authorization: Bearer KEY`, JSON `{ "url": "https://youtu.be/VIDEO_ID", "start_ms": 1000, "end_ms": 11000, "mode": "video", "precise": false }`. Returns `202` with `id` and `status_url`.
- `GET /api/jobs/{id}`: public state, phase, nullable percentage, timestamps, error and completed download URL. Source URL and key details are not exposed.
- `GET /api/jobs/{id}/clip`: public attachment, `Accept-Ranges: bytes`; supports a single closed, open-ended, or suffix byte range (`206`), and `416` for unsatisfiable/multiple ranges. Responses read PostgreSQL in at most 1 MiB chunks and keep a download slot until the body is released.
- `GET /healthz` and `GET /readyz`: liveness and PostgreSQL readiness.

Errors: `400` for invalid ranges/source input; `401` for missing, invalid or revoked creation keys; `404` for missing/expired IDs; `409` for clips not ready; `429` for creation quota/capacity limits or full download slots. Creation quota responses include `Retry-After: 60`; retrying can still fail until a rolling quota window clears. Malformed JSON follows Axum's standard rejection responses.

Jobs progress through queued/running/completed/failed; phases distinguish extraction, downloading, verification and storage. Some yt-dlp/FFmpeg operations do not provide a useful percentage. Queue entries survive restart; interrupted running jobs fail and can be resubmitted. A worker/database failure terminates the server so the service manager can restart it. Only one server instance is supported; a PostgreSQL advisory lock prevents duplicate workers.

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

Per-key admission and global capacity checks run in one serialized database transaction. Temporary job storage is watched once per second with a four-times-output-size bound; container tmpfs is a further hard bound. Job timeouts kill the yt-dlp/FFmpeg process group. Public downloads have bounded concurrency; configure request/connection limits and write timeouts at your HTTPS reverse proxy to protect public endpoints from excessive traffic and slow clients.

## Rootless Podman deployment

Build with `make container`. The image runs as UID 10001 and contains the server, Python/yt-dlp with EJS, FFmpeg/FFprobe and Node. No client assets or build toolchain are included. Quadlets assume PostgreSQL 18's `/var/lib/postgresql` volume layout.

1. Enable the rootless user systemd manager (and lingering if needed).
2. Copy `deploy/*.container`, `deploy/*.network`, and `deploy/*.volume` into `~/.config/containers/systemd/`.
3. Copy executable `deploy/init-db.sh` into `~/.config/ytclip/init-db.sh`.
4. Create three Podman secrets from files: `ytclip-postgres-password` (admin), `ytclip-database-password` (application role), and `ytclip-database-url` containing `postgresql://ytclip:URL_ENCODED_APP_PASSWORD@ytclip-postgres:5432/ytclip?sslmode=disable`. Use distinct random passwords and percent-encode the URL password. Do not commit those files.
5. Run `systemctl --user daemon-reload` and `systemctl --user start ytclip-postgres.service ytclip.service`.
6. Run `podman exec ytclip ytclip key issue personal` and save the key.
7. Put an HTTPS reverse proxy in front of `127.0.0.1:8080`. The database has no published port and lives on an internal network; only the application joins both networks for outbound YouTube access.

The database init script creates a nonsuperuser application role and runs only on first initialization of an empty volume. Changing secret files later does not rotate existing database passwords automatically. App resources default to 1 GiB RAM, two CPUs, 128 processes, and a 512 MiB temporary filesystem; adjust these alongside job limits. Inspect service errors with `journalctl --user -u ytclip` and `podman logs ytclip`.

Backup with `podman exec ytclip-postgres pg_dump -U postgres -d ytclip -Fc > ytclip.dump`; verify using `pg_restore --list ytclip.dump`. To restore, stop the app, restore into a clean `ytclip` database owned by the application role using `pg_restore --no-owner --exit-on-error`, then start the app. Dumps contain clip content and API-key digests. Test restoration before relying on backups. Expiry remains enforced after restoration.

For application updates, rebuild/load the image then restart `ytclip.service`. PostgreSQL major upgrades need an explicit backup/restore or reviewed upgrade procedure; do not change image major versions against an existing volume.
