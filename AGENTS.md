# Development
Read spec.txt before changing behavior. Keep code small and readable.
Write well-formatted source and tests, never minified code. Use normal indentation, one statement per line, and multiline HTML, SQL, JSON and async/macro bodies when needed. Run rustfmt for Rust; also format macro bodies that rustfmt does not expand. Keep generated userscript output readable.
Rust code, Cargo files and Containerfile live in server/; JavaScript source, tests and bundles live in client/. Quadlets and pyinfra live separately in ~/src/i2nfra. Keep root files limited to orchestration, guidance and docs.
The schema is server/schema.sql, applied only to an empty database. There are no migrations: say so when a schema change requires wiping or manually altering deployed databases.
Run make test and make check for relevant changes; integration tests use disposable Podman PostgreSQL.
No browser E2E tests or external YouTube downloads in automated tests.
Commit cohesive, verified changes atomically. Obtain independent subagent reviews after every three implementation steps and address findings.
Never log database passwords or introduce authentication without a requirement.
Creation now requires issued API keys with per-key quotas (user-approved clarification).
UUID v4 clip/status URLs remain public and shareable. Never expose key digests or source URLs in public status.
HTTP byte-range support must retain bounded chunk reads and hold concurrency permits until response-body drop.

Construct the userscript UI with DOM APIs (`createElement`, `append`, `textContent`). YouTube enforces Trusted Types and rejects HTML injection sinks such as `innerHTML`.

The ytclip Makefile owns image push, diagnostics collection, and YouTube cookie upload/rotation. Infrastructure provisioning remains in i2nfra.

Keep the root README user-facing. Technical development and deployment docs belong in server/README.md and client/README.md. Commit client/dist/ytclip.user.js with source changes, update its metadata version for releases, and preserve it during make clean. The default server is https://ytclip.i2n.duckdns.org.
