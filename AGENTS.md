# Development
Read spec.txt before changing behavior. Keep code small and readable.
Rust lives in server/, modern JavaScript in client/, Quadlets in deploy/.
Use numbered SQLx migrations; never rewrite an applied migration.
Run make test and make check for relevant changes; integration tests use disposable Podman PostgreSQL.
No browser E2E tests or external YouTube downloads in automated tests.
Commit cohesive, verified changes atomically. Obtain independent subagent reviews after every three implementation steps and address findings.
Never log database passwords or introduce authentication without a requirement.
