# ytclip server

The server implements the HTTP API, durable queue and clip storage described in [spec.txt](../spec.txt). The [user guide](../README.md) explains how to create and share clips.

## Development

Run commands from the repository root. See [client development](../client/README.md) for userscript details.

Install stable Rust, PostgreSQL 18 through Podman, FFmpeg 8.1 or newer (including FFprobe, H.264 and AAC support), and yt-dlp with its default dependencies and Deno, plus Node.js 22.7+ for the client tests. The sandbox for yt-dlp and FFmpeg needs Linux 6.10 or newer with Landlock enabled, and `setpriv` from util-linux 2.41 or newer. In it, programs can only be in `/usr`, `/opt` or a directory in `PATH`, and only read files there and in `/etc`. The server image always gets the newest yt-dlp when it is built; runtime remote component downloads are disabled.

```
make build
make test
make test-browser
make check
make test-db
make clean
```

`make clean` deletes `server/target/`, preserving the committed userscript and downloaded dependency caches.

`make test` runs Rust and Node unit tests, including a generated black video with silent audio; it does not contact YouTube. `make test-db` starts a disposable Podman PostgreSQL container and runs the ignored database/API tests, each against its own new database, cleaning up after success or failure. `make test-browser` tests the userscript in headless Firefox against a mock page and server; see [client development](../client/README.md#build-and-test). `cargo test --manifest-path server/Cargo.toml -- --ignored` can also use an explicitly provided `TEST_DATABASE_URL` with database creation privileges. Ordinary server credentials do not need those privileges.

GitHub Actions runs `make check test`, `make test-db` and `make test-browser` in parallel on pushes to master and pull requests. CI uses the latest Ubuntu runner's Node.js, Podman, Firefox and distribution FFmpeg. The fake downloader does not need the production FFmpeg network options. Each Rust job caches its own compiled dependencies using rust-cache. The database test pulls the same PostgreSQL image as local development. CI does not deploy or release.

Create a development database, export `DATABASE_URL` and `PUBLIC_URL=http://127.0.0.1:8080`, then run:

```
make run RUN_ARGS='invite issue personal'
make run
```

Startup and all of these commands apply SQLx migrations. Migration 003 removes stored audio-only clips and jobs, including their public links. Count them on the deployed database before applying this migration, and obtain approval if any exist. List accounts with their devices and their usage in the last 24 hours, and revoke one by its ID:

```
make run RUN_ARGS='account list'
make run RUN_ARGS='account revoke ACCOUNT_UUID'
```

Revoking an account, for example after a device was stolen, revokes all of its keys and unused invites. It does not delete clips. A new invite with `--account` gives access to them again.

## Issue invitations

Invite links are the preferred way to set up userscript clients. They point to the server in `PUBLIC_URL`:

```sh
make run RUN_ARGS='invite issue alice'
make run RUN_ARGS='invite issue alice --expires-in 14'
make run RUN_ARGS='invite issue --account ACCOUNT_UUID'
make run RUN_ARGS='invite list'
make run RUN_ARGS='invite revoke INVITE_UUID'
```

With a name, this creates an account. With `--account`, it adds a device to an existing one, which also restores access after all devices were lost. The default validity period is seven days. `--expires-in` accepts 1–365 days. To issue a link on the deployed server, use `make invite-issue NAME=alice` or `make invite-issue ACCOUNT=ACCOUNT_UUID` (and optionally `HOST=...`). Send the displayed link to the recipient. Its code is only displayed once.

The guide at `/invite` explains the installation of ytclip, which then [activates the invite](../client/README.md#activating-an-invite). Treat invitations as credentials until used or expired.

`invite list` reports the status and the account.

The invite guide is embedded from `templates/invite.html` along with the two screenshots from `doc/` at the repository root. No template engine is needed.

## HTTP API

Scripts activate an invite like any other device, once, and keep the key:

```sh
KEY=$(openssl rand -hex 32)
curl --fail --json "{\"code\":\"INVITE_CODE\",\"key\":\"$KEY\"}" https://clips.example/api/invites/redeem
```

Everything under `/c` and the `/invite` guide are public. All endpoints under `/api` require an API key except `/api/invites/redeem`, which requires an invite code.

- `POST /api/jobs`: `Authorization: Bearer KEY`, JSON `{ "url": "https://youtu.be/VIDEO_ID", "start_ms": 1000, "end_ms": 11000, "title": "Optional title" }`. Times are integers in milliseconds; the title is optional. Returns `202` with the `id` and the `share_url`, which works from then on.
- `POST /api/lookups`: `Authorization: Bearer KEY`, JSON `{ "url": "https://youtu.be/VIDEO_ID" }`. Looks the video up in advance so that a clip of it starts faster. Returns `202` without waiting for the result, or `429` after 60 lookups per account and hour or while another lookup is unfinished. Optional: jobs look up videos themselves when needed.
- `GET /api/jobs`: `Authorization: Bearer KEY`. Returns `{ "jobs": [...], "next": 123 }` with all unfinished and failed jobs and the latest 10 clips of the key's account, newest first. `GET /api/jobs?from=NEXT` continues with up to 50 older clips. `next` is `null` on the last page. Each has its `id`, `state`, nullable `progress` in percent, `error`, `share_url`, `views` (clips only), `title`, `start_ms` and `end_ms`.
- `GET /api/jobs/{id}`: `Authorization: Bearer KEY`. Returns one of them, to follow its progress, or `404` if the account does not have it.
- `DELETE /api/jobs/{id}`: `Authorization: Bearer KEY`. Deletes a job of the same account, including its clip and links. A queued job is dropped and a running one stops within about a second, although a lookup in progress finishes and is kept.
- `GET /c/{id}`: public share page with a player and link-preview metadata. It shows the title if there is one, the clip's timestamps and a link to the source video at the start time. Absolute preview URLs use `PUBLIC_URL`. Until the clip is ready, the page returns `503` with `Retry-After`. Failed, deleted and unknown clips return `404`; failed ones have a different message.
- `GET /c/{id}/image.jpg`: the first frame of a video clip, for link previews and the clipper's list. Decoding it is the only decoding in a job, and a failure does not fail the clip.
- `GET /c/{id}/clip.mp4`: public inline media with a suggested filename, `Accept-Ranges: bytes`; supports a single closed, open-ended, or suffix byte range (`206`), and `416` for unsatisfiable/multiple ranges. Responses read PostgreSQL in 1 MiB chunks. Public downloads abort after 30 seconds of stalled socket writes or when the next chunk exceeds the 15-minute response deadline.
- `GET /invite`: public installation guide for invite recipients. It does not consume an invitation. The screenshots are public at `/invite/clipper.webp` and `/invite/clip.webp`.
- `POST /api/invites`: `Authorization: Bearer KEY`. Returns `201` with `{ "url": "..." }`, an invite link that adds a device to the same account within an hour, or `429` if the account got five invites in the last hour.
- `POST /api/invites/redeem`: JSON `{ "code": "INVITE_CODE", "key": "API_KEY" }`, with 64 random hexadecimal digits as the new key. Returns `201`, also when repeated with the same key; `400` for malformed keys, `404` for invalid or unknown codes, `410` for revoked or expired invites and those redeemed with another key. The code authorizes this operation, independent of API keys.
- `GET /healthz` and `GET /readyz`: liveness and PostgreSQL readiness.

Media and images use private one-day caching, so a deleted clip can remain in a browser that played it. Pages and API responses use no-store. Downloads are named after the video title.

Errors: `400` for invalid ranges/source input; `401` for missing, invalid or revoked creation keys; `404` for missing or failed clips and for media that is not ready, or another account's job; `413` for large request bodies; `429` for creation quota/capacity limits or full download slots; `503` for the page of an unfinished clip, or when 64 requests are already being handled. Quota messages name the limit that was reached. Quota, capacity and pending-clip responses include `Retry-After`. Retrying can still fail until a rolling quota window clears. Failed jobs report a fixed, readable message; diagnostic details appear in the logs.

Jobs are queued, running, completed or failed. Progress is null when unknown, for example during a lookup. Lookup results stay in memory for an hour, at most 20 videos; a video made private can still be clipped from an earlier result within that hour.

## Configuration

| Variable | Default |
|---|---:|
| `LISTEN_ADDR` | `127.0.0.1:8080` (`0.0.0.0:8080` in image) |
| `DATABASE_URL` / `DATABASE_URL_FILE` | required; file takes precedence |
| `PUBLIC_URL` | required; HTTPS origin, such as `https://clips.example`, or loopback HTTP origin for development. Used in invitations and link previews |
| `RUST_LOG` | tracing filter |
| `YOUTUBE_COOKIES_FILE` | optional YouTube-only Netscape cookie file in a private writable directory; updated after each lookup |
| `HC_ALIVE_URL` | optional secret address of a [Healthchecks.io](https://healthchecks.io) check, which gets a report at startup and every hour while the worker and database work. Give it a period of one hour and a grace time of two |
| `HC_CLIPS_URL` | the same for another check, where each clip reports success, or the reason if it failed because of the server, yt-dlp or YouTube. Give it the longest period, 365 days, because no reports are normal without clips |
| `METRICS_URL` | optional origin of a [VictoriaMetrics](https://docs.victoriametrics.com/) server, such as `http://ytclip-metrics:8428`, which gets all metrics every 15 seconds |

Fixed limits:

| Limit | Value |
|---|---:|
| Active jobs | 1 |
| Requested clip duration | 120 seconds |
| Clip size | 100 MB |
| Job timeout | 900 seconds |
| Concurrent public downloads | 16, at most half for one clip |
| Accepted jobs per account per rolling minute | 5 |
| Lookups per account per rolling hour | 60 |
| Pending jobs per account | 20 |
| Requested duration per account per rolling 24 hours | 30 minutes |
| Global pending jobs | 100 |
| Stored clips | 10 GB |

The job timeout excludes queue time. Admission accepts at most four concurrent submissions; others wait up to one second. The server handles at most 64 concurrent requests.

yt-dlp limits socket waits to 20 seconds, retries to two with backoff, and pauses one second between extraction requests. FFmpeg uses 10 MB requests, a 20-second network timeout, two codec threads, and an emergency output size cap 1 MB above the accepted clip limit. Temporary job storage is watched once per second with a four-times-output-size bound; container tmpfs is a further hard bound.

The server limits API request bodies to 16 KiB. Put it behind an HTTPS reverse proxy that buffers request bodies up to that limit (`request_buffers` in Caddy). Configure additional request limits there as needed. The server does not limit request body time.

## Storage

PostgreSQL stores jobs, clips and media chunks in `jobs`, `clips` and `clip_chunks`. Publishing makes room according to the [storage decision](../spec.txt) until the total fits the storage limit above. Submitting removes failed jobs after seven days and submissions after 24 hours. There is no periodic garbage collection.

Opening a share page counts as a view, except for the link previews of chat apps, which are recognized by user agent. Reloads count again; opening the media file directly does not count.

`ytclip account list` shows how much each account stores.

The storage limit measures media bytes. Thumbnails and database overhead need extra disk space; leave about 30% more room than the limit.

## Image build and deployment

`make container` builds `localhost/ytclip:latest`; override `IMAGE` and `TAG` as needed.
It pulls current base images and reinstalls system packages at least once a day. To force that
after a security update, run `make container PATCH_DATE=$(date +%s)`.

Commands that reach the server need its SSH address in `HOST`. Set it once in `local.mk` at the
root of the repository, which git ignores, or pass it to each command:

```make
HOST ?= user@server
```

`make push` builds the image and exports it as an OCI image layout. It uses rsync
over SSH to synchronize the compressed, content-addressed layers into
`~/.cache/ytclip/deploy-image/` on the server, then imports the image into the
remote user's Podman image store. Install rsync on both machines. The first push
transfers the entire compressed image; later pushes transfer changed layers and
metadata. The push prints each step, rsync transfer progress and statistics, and
elapsed times. Install `pv` locally for live export throughput. The cache retains
only the latest layout and can be deleted to reclaim space at the cost of a full
transfer next time. Run one push at a time.
`make deploy` builds and pushes the image, then restarts the remote user's ytclip service.
Deploy the server before publishing its matching userscript. Rebuild regularly for
Debian testing security updates.

On shutdown, the Quadlet gives systemd 30 seconds to stop the service, and Podman defaults
to killing the container after 10 seconds, shorter than the public download deadline.
A worker or database failure terminates the service so systemd can restart it.

Quadlets, PostgreSQL initialization, HTTPS routing, secrets and provisioning are maintained
separately.

### When YouTube breaks yt-dlp

Each image has the newest nightly build of yt-dlp from the day it was built, so `make deploy` is the usual fix. If an image was already built that day, add `PATCH_DATE=$(date +%s)` for a newer one. If a nightly build is broken itself, pin another version in `Containerfile`.

## Backup

`make backup` saves the deployed database in `backups/`, which git ignores, without the videos: it has the accounts, digests of keys, and details and thumbnails of clips. It uses the container `ytclip-postgres`. Keep the file private.

To restore one, stop ytclip, restore into an empty database that belongs to the `ytclip` role, and delete the clips, which have no video anymore:

```sh
pg_restore --no-owner --role=ytclip --exit-on-error -d ytclip ytclip.dump
psql -d ytclip -c 'DELETE FROM clips'
```

## Debugging deployed jobs

Run `make status` (or `make run RUN_ARGS=status` against a development database) to see the queue, its oldest waiting job, stored bytes against the limit, failures grouped by message over 24 hours and seven days, and the 20 most recent failed jobs within seven days. Use job IDs to find details in the service logs. Deleted jobs and expired failures are absent.

Run `make dump-logs` (optionally with `LOG_LINES=500`) after reproducing a failure. It saves recent service journal and container logs, along with media tool versions, in ignored `server/logs/` files. Log entries include processing duration in milliseconds, published bytes, and subprocess exit status. Job-triggered lookup failures carry a job ID. Failed unauthenticated media runs include up to 16 lines of stderr with URL tokens redacted. Authenticated runs report only safe error categories. Collect these diagnostics after updating the server image and reproducing the error.

## Metrics

With `METRICS_URL`, the server pushes metrics about requests, submissions, jobs, lookups, share links, storage and its database connections. Their names start with `ytclip_`. They count from the start of the server and never include accounts, videos, clips or addresses. Events of the last seconds before a restart can be missing, and so are invites issued on the command line. Use `make status` to find out about single jobs.

Code reports an `Event` to the `Metrics` interface in `src/metrics.rs`, which knows all names and labels. Without `METRICS_URL`, it ignores events.

`dashboards/ytclip.json` is a [dashboard for VictoriaMetrics' web interface](https://github.com/VictoriaMetrics/VictoriaMetrics/tree/master/app/vmui#predefined-dashboards), which can only read it from a file. The server image has it in `/usr/share/ytclip/dashboards`, so the VictoriaMetrics container can mount that image and set `-vmui.customDashboardsPath`. It reads a new dashboard after a restart with the new image. Each start of the server has its own `start` label: add series up with `sum` or `max` to ignore it. Charts are about 30 seconds late.

Writing to VictoriaMetrics needs no login, so keep it on a private network. A reverse proxy only has to forward `/vmui/*`, `/prometheus/vmui/*`, `/prometheus/api/v1/query`, `/prometheus/api/v1/query_range`, `/prometheus/api/v1/labels` and `/prometheus/api/v1/label/*/values`, but must reject paths with `..`, encoded or not, because VictoriaMetrics reads them differently.

## Optional YouTube session

The server accepts a YouTube-only Netscape cookies file via `YOUTUBE_COOKIES_FILE`. A missing file, or one with only the Netscape header, keeps downloads unauthenticated. yt-dlp saves cookies only when it exits, so a lookup that times out after two minutes keeps the old ones. The file is replaced by renaming, so mount its directory.

Use a dedicated account and export only cookies for `youtube.com` in Netscape format using the [yt-dlp cookie guidance](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies). Store the export outside the repositories with permissions `600`, and never use it elsewhere. Run `make ytclip-cookies COOKIE_FILE=/path/to/youtube-cookies.txt` only to seed the session or replace one that YouTube has ended. It writes `~/.local/share/ytclip/youtube/cookies.txt` on the host; the next lookup uses it without a restart. Provision the directory and its mount beforehand.
