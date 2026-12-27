.PHONY: build run test test-client check container test-db
build:
	cargo build --locked
	mkdir -p client/dist
	cat client/src/header.txt client/src/core.js client/src/app.js > client/dist/ytclip.user.js
run:
	cargo run --bin ytclip
test: test-client
	cargo test --locked
test-client:
	node --test client/tests/*.test.mjs
check:
	cargo fmt --all -- --check
	cargo clippy --all-targets -- -D warnings
container:
	podman build -t localhost/ytclip:latest .
test-db:
	sh server/test-db.sh
