#!/bin/sh
set -eu
name="ytclip-test-$$"
password="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
cleanup() { podman rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT HUP INT TERM
podman run -d --name "$name" -e POSTGRES_PASSWORD="$password" -p 127.0.0.1::5432 docker.io/library/postgres:18 >/dev/null
attempt=0
until podman exec "$name" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 60 ]; then echo 'PostgreSQL did not become ready' >&2; exit 1; fi
    sleep 1
done
port="$(podman port "$name" 5432/tcp | sed 's/.*://')"
TEST_DATABASE_URL="postgresql://postgres:$password@127.0.0.1:$port/postgres" cargo test --manifest-path server/Cargo.toml --locked -- --ignored
