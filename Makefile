IMAGE ?= ytclip
TAG ?= latest
HOST ?= i2n@i2nvps
SSH_OPTS ?= -o BatchMode=yes -o ConnectTimeout=15

.PHONY: build run test test-client check container test-db clean
build:
	cargo build --manifest-path server/Cargo.toml --locked
	mkdir -p client/dist
	cat client/src/header.txt client/src/core.js client/src/app.js > client/dist/ytclip.user.js
run:
	cargo run --manifest-path server/Cargo.toml --bin ytclip -- $(RUN_ARGS)
test: test-client
	cargo test --manifest-path server/Cargo.toml --locked
test-client:
	node --test client/tests/*.test.mjs
check:
	cargo fmt --manifest-path server/Cargo.toml --all -- --check
	cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
container:
	podman build -t $(IMAGE):$(TAG) -f server/Containerfile .

.PHONY: push
push: SHELL := /bin/bash
push: .SHELLFLAGS := -e -o pipefail -c
push: container
	podman save $(IMAGE):$(TAG) | ssh $(SSH_OPTS) $(HOST) podman load
test-db:
	sh server/test-db.sh

clean:
	cargo clean --manifest-path server/Cargo.toml
	rm -rf client/dist
