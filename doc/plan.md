# Plan: simplify, make failures visible, add CI

Temporary. **Delete this file, and `doc/` if it is then empty, in the commit that finishes the last step.** Whatever stays true belongs in `spec.txt` or the READMEs. Tick steps off as they are committed.

Each step is one or more atomic commits that also update the docs it affects. Run `make check`, `make test` and `make test-db` for each, and `make test-browser` when the client changes. Get an independent subagent review after every three steps, as `AGENTS.md` asks.

## 1. Turn limits into constants

- [x] Keep only what differs between installations: `DATABASE_URL`/`DATABASE_URL_FILE`, `PUBLIC_URL`, `YOUTUBE_COOKIES_FILE`, `LISTEN_ADDR` and `RUST_LOG`.
- [x] Remove the 11 numeric variables and their parsing from `server/src/config.rs`. The deployment in i2nfra sets none of them, so their present defaults stay in force.
- [x] Keep the values as `Config` fields with fixed defaults, because tests override several of them.
- [x] Replace the test of numeric settings. Update the table in `server/README.md`, the "configurable" limits in `spec.txt`, and the mentions of settings in i2nfra's `YTCLIP.md`.

`LONGEST` in `client/src/range.js` stays a second copy of the 120 seconds. Point to each from a comment at the other.

## 2. Remove audio-only clips

Breaks API scripts that send `mode`, and deletes stored audio clips with their links.

- [ ] First count the audio clips on the server, read-only. If there are any, tell the user the number and get their OK before deploying this. Production SSH access unavailable; no deployment performed.
- [x] Add migration `003`: delete audio jobs and clips, then drop the `mode` column of both tables. Do not edit `001` or `002`.
- [x] Remove `mode` from the API and from `client/src/app.js`.
- [x] Replace the `Format` table in `server/src/media.rs` with constants for the one format. Remove the audio branches in `media.rs`, `worker.rs` and `share.rs`, and `clip.opus`.
- [x] Update the fixtures and tests, `spec.txt` and `server/README.md`.
- [x] Release a userscript version. Verified the server ignores the `mode` that older scripts send. Deploy the server before publishing the script, since older servers require the field.

## 3. Remove repetition from the docs

One place for each fact:

| File | Has |
|---|---|
| `README.md` | How to use ytclip |
| `client/SPEC.md` | What the clipper does |
| `spec.txt` | Requirements and decisions, with their reasons |
| `server/README.md` | API reference, configuration, development and operation |
| `client/README.md` | How the client is built, and why |

- [x] Remove endpoint details from `spec.txt` that `server/README.md` has, and reasons from the README that the spec has. Move anything that only one of them says before deleting the rest.
- [ ] Remove "Wiping the deployed database", after confirming that the server already runs the current schema. Production SSH access is unavailable.
- [x] Document `make deploy`, correct the statement that this repository does not deploy, and add the target to `.PHONY`.

## 4. Stop the worker first on shutdown

Suspected from reading `server/src/main.rs`, not reproduced: the server waits for open downloads before it aborts the worker, which can start more jobs meanwhile.

- [x] Verify first, with a test or a local server and a fake downloader: keep a download open, queue two jobs, send SIGTERM, and see whether the second one starts after the first ends.
- Reproduced: with a public download held open, the second queued job started after SIGTERM.
- [x] If it does, stop taking jobs as soon as the signal arrives, and end the running one with its process group. Keep the result as a regression test.
- [x] Check how long Podman waits before it kills the container, compared with `TimeoutStopSec=30` in i2nfra and downloads of up to 15 minutes. Local Podman defaults to 10 seconds; deployed version could not be checked.

Interrupted jobs stay failed. They are not requeued (decided).

## 5. Show failures

What can be seen today:

| Question | Today |
|---|---|
| Which clips failed, and why? | `jobs.error` has the fixed message for up to 7 days, unless the user deletes the job. The detail is only in the logs. |
| Is it one video or all of YouTube? | Nothing compares failures with successes. |
| Do lookups fail? | A log line without a job or video. Failed advance lookups are not stored. |
| Is the YouTube session still valid? | Not shown. YouTube logging it out is skipped silently in `cookies.rs`. |
| Are clips slow? | No durations are kept. |
| Is storage filling up? | `account list` shows it per account, without the total, the limit or the disk. |
| Which versions are running? | `make dump-logs` |

- [x] **Failures first:** add `ytclip status`, and `make status` to run it on the server. It shows, for the last 24 hours and 7 days, the failures grouped by message with the latest time, and the most recent failed jobs with ID, account, video and time. IDs lead to the details in the logs.
- [x] Also show there the queue, the age of the oldest waiting job, and the stored total against the limit.
- [x] Log one line per finished job with its ID, duration and size, and one when YouTube logs the session out. Add the job ID to lookup failures where a job caused them. Never log cookies, signed addresses, titles or keys.
- [ ] Then decide with the user, from real use, whether to go further: a success rate, which needs outcomes that outlive deleted jobs and evicted clips, or a notification when several clips fail in a row.

No metrics server or dashboards: too much for one instance.

## 6. Poll once for all pending clips

Today each pending clip requests the list of 100 jobs every second by itself, in `waitForClip` in `client/src/server.js`. One loop can fetch the list and update all of them.

- [ ] Run the loop only while clips are pending. Keep what `waitForClip` does now: back off transient failures and give up after a minute of them, stop when the key changes, and report deleted and failed clips.
- [ ] A clip added while a request is on its way is not in that answer. Do not report it as deleted.
- [ ] Test that several pending clips cause one request at a time, and that one failing does not affect the others.
- [ ] Only do this if it stays about as small as the present code. Otherwise drop it: the load is harmless.

## 7. CI

One GitHub Actions workflow, for pushes to `master` and pull requests. It is free, because the repository is public. It only calls make targets, in three parallel jobs:

- [x] `make check test`
- [x] `make test-db`, with the runner's Podman
- [x] `make test-browser`, with the runner's Firefox

- [ ] Try the runner's own FFmpeg first. The tests use fake downloads, so they may not need the 8.1 that the server does. Use a container only if they fail without it.
- [x] Cache Cargo dependencies, give the workflow read-only permissions, and cancel outdated runs.

No image builds, deploys, releases or scheduled runs, and no requests to YouTube.

## Postponed

Backups. Not part of this plan.
