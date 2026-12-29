# ytclip server

A small YouTube clip service with a Firefox-first userscript client. Create video clips (H.264/AAC MP4). Clips start and end at the requested times without re-encoding; a few seconds before the start can remain hidden in the MP4 file. Only public finite videos with compatible source streams are supported. An optional server-managed YouTube session can be configured with a cookie file.

Creation requires an API key. Share pages and clips are public bearer links with random UUID v4 identifiers: anyone you give the URL can use it while the clip exists. Jobs can be listed and deleted only with the keys of the account that created them. Clips have no expiry date; see [storage](#storage). Failed jobs are removed after seven days, when another job is submitted. Revoking a creation key does not revoke existing share links.

## Development

Run commands from the repository root. See [client development](../client/README.md) for userscript details.

Install stable Rust, PostgreSQL 18 through Podman, FFmpeg 8.1 or newer (including FFprobe, H.264 and AAC support), and yt-dlp with its default dependencies and Deno, plus Node.js 22.7+ for the client tests. yt-dlp runs YouTube's JavaScript in Deno, which denies it access to files, environment variables and the network. Media programs start with only `PATH` and `HOME` set, so they do not see `DATABASE_URL`. Pin deployed yt-dlp via the server/Containerfile build argument and rebuild when updating it; runtime remote component downloads are disabled.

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

GitHub Actions runs `make check test`, `make test-db` and `make test-browser` in parallel on pushes to master and pull requests. CI uses the runner's Podman, Firefox and distribution FFmpeg; the fake downloader does not need the production FFmpeg network options. It caches Cargo dependencies and does not deploy or release.

Create a development database, export `DATABASE_URL` and `PUBLIC_URL=http://127.0.0.1:8080`, then run:

```
make run RUN_ARGS='invite issue personal'
make run
```

An account owns clips, jobs and quotas. Each of its devices has its own API key, which it generates when it activates an invite. The database only has the SHA-256 digests of keys and invite codes. UUID job identifiers have 122 random bits.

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

With a name, this creates an account. With `--account`, it adds a device to an existing one, which also restores access after all devices were lost. The default validity period is seven days. `--expires-in` accepts 1–365 days. To issue a link on the deployed server, use `make invite-issue NAME=alice` or `make invite-issue ACCOUNT=ACCOUNT_UUID` (and optionally `HOST=...`). Send the displayed link to the recipient. Its code is only displayed once and only its SHA-256 digest is stored.

The guide at `/invite` explains the installation of ytclip, which then [activates the invite](../client/README.md#activating-an-invite). Treat invitations as credentials until used or expired. Deploy the server and publish the userscript together.

Redemption adds an API key to the account of the invite and marks the invite redeemed in one transaction. `invite list` reports the status and the account.

The invite guide is embedded from `templates/invite.html`; no template engine is needed.

## HTTP API

Scripts activate an invite like any other device, once, and keep the key:

```sh
KEY=$(openssl rand -hex 32)
curl --fail --json "{\"code\":\"INVITE_CODE\",\"key\":\"$KEY\"}" https://clips.example/api/invites/redeem
```

Everything under `/c` and the `/invite` guide are public. All endpoints under `/api` require an API key except `/api/invites/redeem`, which requires an invite code.

- `POST /api/jobs`: `Authorization: Bearer KEY`, JSON `{ "url": "https://youtu.be/VIDEO_ID", "start_ms": 1000, "end_ms": 11000, "title": "Optional title" }`. Returns `202` with the `id` and the `share_url`, which works from then on.
- `POST /api/lookups`: `Authorization: Bearer KEY`, JSON `{ "url": "https://youtu.be/VIDEO_ID" }`. Looks the video up in advance so that a clip of it starts faster. Returns `202` without waiting for the result, or `429` after 60 lookups per account and hour or while another lookup is unfinished. Optional: jobs look up videos themselves when needed.
- `GET /api/jobs?limit=20`: `Authorization: Bearer KEY`. Returns `{ "jobs": [...] }` with the jobs and clips of the key's account, newest first (at most 100). Each has its state, nullable percentage, creation time, error, share URL, number of views (clips only), `title`, source `url`, `start_ms` and `end_ms`.
- `DELETE /api/jobs/{id}`: `Authorization: Bearer KEY`. Deletes a job of the same account, including its clip and links. A queued job is dropped and a running one stops within about a second, although a lookup in progress finishes and is kept.
- `GET /c/{id}`: public share page with a player and link-preview metadata. It shows the title if there is one, the clip's timestamps and a link to the source video. Until the clip is ready, it is a `503` with `Retry-After` that browsers show and reload, and for a failed clip a `404`.
- `GET /c/{id}/image.jpg`: the first frame of a video clip, for link previews. Decoding it is the only decoding in a job, and a failure does not fail the clip.
- `GET /c/{id}/clip.mp4`: public inline media with a suggested filename, `Accept-Ranges: bytes`; supports a single closed, open-ended, or suffix byte range (`206`), and `416` for unsatisfiable/multiple ranges. Responses read PostgreSQL in 1 MiB chunks and keep a download slot until the body is released.
- `GET /invite`: public installation guide for invite recipients. It does not consume an invitation.
- `POST /api/invites`: `Authorization: Bearer KEY`. Returns `201` with `{ "url": "..." }`, an invite link that adds a device to the same account within an hour, or `429` if the account got five invites in the last hour.
- `POST /api/invites/redeem`: JSON `{ "code": "INVITE_CODE", "key": "API_KEY" }`, with 64 random hexadecimal digits as the new key. Returns `201`, also when repeated with the same key; `400` for malformed keys, `404` for invalid or unknown codes, `410` for revoked or expired invites and those redeemed with another key. The code authorizes this operation, independent of API keys.
- `GET /healthz` and `GET /readyz`: liveness and PostgreSQL readiness.

Every response, including public media and images, has `X-Robots-Tag: noindex`, so that search engines do not list clips.

Errors: `400` for invalid ranges/source input; `401` for missing, invalid or revoked creation keys; `404` for missing or failed clips and for media that is not ready, or deleting another account's job; `413` for large request bodies; `429` for creation quota/capacity limits or full download slots; `503` for the page of an unfinished clip, or when 64 requests are already being handled. Quota messages name the limit that was reached, and all these responses include `Retry-After`. Retrying can still fail until a rolling quota window clears. Failed jobs report a fixed, readable message; safe diagnostic details appear in the logs.

Jobs are queued, running, completed or failed. A running job first looks up the video's formats and signed addresses with yt-dlp, one video at a time. The result stays in memory for an hour (at most 20 videos), so the lookup is skipped if the client asked for the lookup in advance or the video was clipped recently. A second yt-dlp run downloads from that result, with a duration/live-source filter. If an earlier result is rejected or no longer works, the job looks the video up again once. A video made private can still be clipped from an earlier result for up to an hour. FFmpeg section downloads report progress from processed media time. The percentage is null when it is unknown, for example during a lookup. Queue entries survive restart; interrupted running jobs fail and can be resubmitted. On shutdown, stop the worker and lookups before draining public downloads. The Quadlet gives systemd 30 seconds to stop the service, and Podman defaults to killing the container after 10 seconds, shorter than the 15-minute public download deadline. A worker/database failure terminates the server so the service manager can restart it. Only one server instance is supported; a PostgreSQL advisory lock prevents duplicate workers.

## Configuration

| Variable | Default |
|---|---:|
| `LISTEN_ADDR` | `127.0.0.1:8080` (`0.0.0.0:8080` in image) |
| `DATABASE_URL` / `DATABASE_URL_FILE` | required; file takes precedence |
| `PUBLIC_URL` | required; HTTPS origin, such as `https://clips.example`, or loopback HTTP origin for development. Used in invitations and link previews |
| `RUST_LOG` | tracing filter |
| `YOUTUBE_COOKIES_FILE` | optional YouTube-only Netscape cookie file in a private writable directory; updated after each lookup |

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

Daily quotas count requested duration for accepted jobs, including failed jobs.

Keys are checked before the request body is read. At most four submissions enter admission concurrently; others wait up to one second. Keys are checked before the global admission lock, then rechecked under a row lock in the serialized quota transaction. yt-dlp limits socket waits to 20 seconds, retries to two, and pauses one second between extraction requests. FFmpeg downloads in 10 MB requests, because YouTube throttles longer ones; in tests this was about four times faster. This requires FFmpeg 8.1 or newer. The image therefore uses Debian testing, whose security fixes can arrive later than in the stable release; rebuild it regularly. FFmpeg uses a 20-second network timeout, two codec threads, and an emergency output size cap 1 MB above the accepted clip limit. Final size and media checks remain authoritative. Temporary job storage is watched once per second with a four-times-output-size bound; container tmpfs is a further hard bound. Job timeouts kill the yt-dlp/FFmpeg process group. Public downloads abort after 30 seconds of stalled socket writes or when the next chunk exceeds the 15-minute response deadline. The server does not limit how long a request body takes. Put it behind an HTTPS reverse proxy that buffers request bodies up to 16 KB (`request_buffers` in Caddy), and never expose it directly. Configure additional request limits there as needed.

## Storage

A running job is a row in `jobs`. When it finishes, one transaction replaces it with a row in `clips` with the same ID, stores the media in `clip_chunks`, and deletes other clips if the total exceeds 10 GB:

1. Clips of unused accounts go first: those whose stored clips were all created and last viewed over 90 days ago.
2. Then the accounts that store the most lose their least recently viewed clips.

An account in use therefore never loses clips that fit in an equal share of the storage, and can use more while there is room. Views decide which of an account's own clips stay, and can never push another account in use below its equal share. There is no background cleanup, and new clips are refused only when one is larger than its account's equal share and the other accounts need the rest.

Opening a share page counts as a view, except for the link previews of chat apps, which are recognized by user agent. Reloads count again; opening the media file directly does not count.

Browsers may cache clips and images for a day, so a deleted clip can remain in the browsers that played it. Pages are never cached. `ytclip account list` shows how much each account stores.

PostgreSQL reuses the space of deleted clips only after vacuuming, so the server vacuums `clip_chunks` whenever it deletes clips to make room. Thumbnails and database overhead are not counted either, so leave about 30% more disk space than 10 GB.

Accounts also take turns in the job queue, so one with many queued jobs does not hold up the others.

## Image build and push

`make container` builds `localhost/ytclip:latest`; override `IMAGE` and `TAG` as needed.
It pulls current base images and reinstalls system packages at least once a week. To force that
after a security update, run `make container PATCH_DATE=$(date +%s)`.
`make push HOST=i2n@i2nvps` builds the image and transfers it through SSH into the
remote user's Podman image store. It does not restart or provision services.

Quadlets, PostgreSQL initialization, Caddy routing, secrets and pyinfra provisioning
are maintained separately in `~/src/i2nfra`; see its `YTCLIP.md`. Application and
database configuration follow the existing i2nclip separation. No production deploy
is performed by this repository's build/push targets.

### Wiping the deployed database

The migrations were combined into one again when accounts were added, so any database created before that must be wiped once; the server refuses to start with it. After pushing the new image, this deletes all clips, history, accounts and API keys, and starts it with empty tables:

```
ssh i2n@i2nvps 'systemctl --user stop ytclip && podman exec ytclip-postgres psql -U postgres -d ytclip -c "DROP OWNED BY ytclip" && systemctl --user start ytclip'
```

Issue new invitations afterwards with `make invite-issue NAME=personal`. The invite code is shown only once.

## Debugging deployed jobs

Run `make status` (or `make run RUN_ARGS=status` against a development database) to see the queue, its oldest waiting job, stored bytes against the limit, failures grouped by message over 24 hours and seven days, and the 20 most recent failed jobs within seven days. Use job IDs to find details in the service logs. Deleted jobs and expired failures are absent.

Run `make dump-logs` (optionally `HOST=i2n@i2nvps LOG_LINES=500`) after reproducing a failure. It saves recent service journal and container logs, along with media tool versions, in ignored `server/logs/` files. Finished jobs log their ID, processing duration in milliseconds and published bytes (zero on failure). Failed subprocesses log their exit status and job ID at warning level. Job-triggered lookup failures include the job ID. Media subprocess errors log safe categories and exit status. Raw stderr can contain titles, signed media addresses or session credentials. The job list reports only a fixed message for known causes. Collect these diagnostics after updating the server image and reproducing the error.

## Optional YouTube session

The server accepts a YouTube-only Netscape cookies file via `YOUTUBE_COOKIES_FILE`. A missing file, or one with only the Netscape header, keeps downloads unauthenticated. Only lookups use it, each with a private copy in its own temporary directory; downloads use signed addresses and need no cookies. YouTube refreshes cookies as they are used and can end a session that keeps sending old values, so the server writes the refreshed cookies back after every lookup. yt-dlp saves cookies only when it exits, so a lookup that times out after two minutes keeps the old ones. The server logs when YouTube ends the session, skips logged-out cookies and never overwrites a file uploaded during the lookup. The file is replaced by renaming, so mount its directory, not the file itself. Lookups run one at a time, so they never overwrite each other's refreshed cookies. Authenticated jobs must explicitly resolve to publicly available videos. The userscript never receives the account credentials.

Use a dedicated account and export only cookies for `youtube.com` in Netscape format using the [yt-dlp cookie guidance](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies). Store the export outside the repositories with permissions `600`, and never use it elsewhere. Run `make ytclip-cookies COOKIE_FILE=/path/to/youtube-cookies.txt` only to seed the session or replace one that YouTube has ended. It writes `~/.local/share/ytclip/youtube/cookies.txt` on the host; the next lookup uses it without a restart. The directory and mount are provisioned as documented in `~/src/i2nfra/YTCLIP.md`.
