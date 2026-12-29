# Development
**VERY IMPORTANT: this project is greenfield. Never write backward-compatibility code.** Do not support older servers, userscripts, API shapes, stored settings or data formats, and do not add version checks, legacy fallbacks or transition paths. Change both sides at once and delete the old behavior with its tests and docs. Compatibility code only hinders us. If a change breaks an existing installation or stored data, say so instead of working around it.

Read spec.txt before changing behavior, and client/SPEC.md for what the clipper does. Keep both up to date. Keep code small and readable.
Write well-formatted source and tests, never minified code. Use normal indentation, one statement per line, and multiline HTML, SQL, JSON and async/macro bodies when needed. Run rustfmt for Rust; also format macro bodies that rustfmt does not expand. Keep generated userscript output readable.
Rust code, Cargo files and Containerfile live in server/; JavaScript source, tests and bundles live in client/. Quadlets and provisioning live in a separate repository; local.mk, which git ignores, tells where. Keep root files limited to orchestration, guidance and docs.
Use numbered SQLx migrations; never rewrite an applied migration.
Run make test and make check for relevant changes, and make test-browser for userscript changes; integration tests use disposable Podman PostgreSQL.
Keep browser tests few and fast: make test-browser runs the userscript in headless Firefox against a mock page and server, without dependencies. Never contact YouTube in automated tests.
Commit cohesive, verified changes atomically. Obtain independent subagent reviews after every three implementation steps and address findings.
Never log database passwords or introduce authentication without a requirement.
Accounts own clips and quotas; each device has its own API key, added through an invite. Never copy keys between devices.
Everything under /c is public and shareable through UUID v4 URLs; all endpoints under /api require an API key except /api/invites/redeem, which requires an invite code. The /invite guide is public. Share pages show the source video; never expose account or key details under /c.
HTTP byte-range support must retain bounded chunk reads and hold concurrency permits until response-body drop.

Construct the userscript UI with DOM APIs (`createElement`, `append`, `textContent`). YouTube enforces Trusted Types and rejects HTML injection sinks such as `innerHTML`.

The ytclip Makefile owns image push, diagnostics collection, and YouTube cookie upload/rotation. Infrastructure provisioning lives elsewhere. Never name private hosts or infrastructure repositories in tracked files; put them in local.mk.

Keep the root README user-facing. Technical development and deployment docs belong in server/README.md and client/README.md. Commit client/dist/ytclip.user.js with source changes, update its metadata version for releases, and preserve it during make clean. The default server is https://ytclip.i2n.duckdns.org.
