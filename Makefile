# Settings of this computer, such as HOST.
-include local.mk

IMAGE ?= ytclip
TAG ?= latest
HOST ?= $(error Set HOST to user@server, here or in local.mk)
SSH_OPTS ?= -o BatchMode=yes -o ConnectTimeout=15
LOG_LINES ?= 200
# Reinstall system packages and yt-dlp in the image at least once a day.
PATCH_DATE ?= $(shell date +%F)
# Sources are ordinary JavaScript in dependency order.
CLIENT_SOURCES := $(addprefix client/src/,header.js youtube.js server.js range.js styles.js dom.js preview.js trimmer.js clips.js invite.js app.js main.js)
CLIENT_BUNDLE := client/dist/ytclip.user.js

.PHONY: build bundle run check clean \
        test test-client test-browser test-db \
        container push deploy \
        status backup dump-logs ytclip-cookies invite-issue

build:
	$(MAKE) bundle
	cargo build --manifest-path server/Cargo.toml --locked
bundle check: SHELL := /bin/bash
bundle check: .SHELLFLAGS := -e -o pipefail -c
bundle:
	mkdir -p client/dist
	@tmp=$$(mktemp "$(CLIENT_BUNDLE).XXXXXX"); \
	  trap 'rm -f "$$tmp"' EXIT; \
	  { cat $(CLIENT_SOURCES); printf '\n}\n'; } > "$$tmp"; \
	  node --check < "$$tmp"; \
	  chmod 644 "$$tmp"; \
	  mv "$$tmp" $(CLIENT_BUNDLE)
run:
	cargo run --manifest-path server/Cargo.toml --bin ytclip -- $(RUN_ARGS)
check:
	cargo fmt --manifest-path server/Cargo.toml --all -- --check
	cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
	{ cat $(CLIENT_SOURCES); printf '\n}\n'; } | cmp - $(CLIENT_BUNDLE)
	node --check $(CLIENT_BUNDLE)
clean:
	cargo clean --manifest-path server/Cargo.toml

test:
	$(MAKE) test-client
	cargo test --manifest-path server/Cargo.toml --locked
test-client:
	$(MAKE) bundle
	node --test client/tests/*.test.mjs
test-browser:
	$(MAKE) bundle
	node --test client/e2e/*.test.mjs
test-db:
	sh server/test-db.sh

container:
	podman build --pull=always --build-arg PATCH_DATE=$(PATCH_DATE) -t $(IMAGE):$(TAG) -f server/Containerfile .

push: SHELL := /bin/bash
push: .SHELLFLAGS := -e -o pipefail -c
push:
	$(MAKE) container
	mkdir -p server/target
	@layout=$$(mktemp -d server/target/ytclip-push.XXXXXX); \
	  trap 'rm -rf "$$layout"' EXIT; \
	  podman save --format oci-archive "$(IMAGE):$(TAG)" | tar -x -C "$$layout"; \
	  ssh $(SSH_OPTS) $(HOST) 'mkdir -p -m 700 .cache/ytclip/deploy-image'; \
	  rsync -rt --checksum --delete-delay --stats -e 'ssh $(SSH_OPTS)' \
	    "$$layout/" "$(HOST):.cache/ytclip/deploy-image/"; \
	  ssh $(SSH_OPTS) $(HOST) 'bash -o pipefail -c "cd .cache/ytclip/deploy-image && tar -cf - oci-layout index.json blobs | podman load"'
deploy:
	$(MAKE) push
	ssh $(SSH_OPTS) $(HOST) systemctl --user restart ytclip
status:
	ssh $(SSH_OPTS) $(HOST) podman exec ytclip ytclip status

# Everything but the videos. An interrupted dump leaves no file that looks complete.
backup:
	mkdir -p backups
	@umask 077; file=backups/ytclip-$$(date +%Y%m%d-%H%M%S).dump; \
	  trap 'rm -f "$$file.tmp"' EXIT; \
	  ssh $(SSH_OPTS) $(HOST) 'podman exec ytclip-postgres pg_dump -U postgres -d ytclip -Fc --exclude-table-data=clip_chunks' > "$$file.tmp" \
	  && mv "$$file.tmp" "$$file" \
	  && echo "Saved $$file"

dump-logs:
	mkdir -p server/logs
	@umask 077; status=0; \
	  ssh $(SSH_OPTS) $(HOST) 'journalctl --user -u ytclip.service -n $(LOG_LINES) --no-pager' > server/logs/journal.log 2>&1 || status=1; \
	  ssh $(SSH_OPTS) $(HOST) 'podman logs --tail $(LOG_LINES) ytclip' > server/logs/container.log 2>&1 || status=1; \
	  ssh $(SSH_OPTS) $(HOST) 'podman exec ytclip yt-dlp --version; podman exec ytclip deno --version; podman exec ytclip ffmpeg -version; podman exec ytclip ffprobe -version' > server/logs/versions.log 2>&1 || status=1; \
	  echo 'Diagnostics saved in server/logs/'; \
	  exit $$status

ytclip-cookies:
	@test -n "$(COOKIE_FILE)" && test -s "$(COOKIE_FILE)" || { echo 'Set COOKIE_FILE to a YouTube-only Netscape cookies file' >&2; exit 1; }
	ssh $(SSH_OPTS) $(HOST) 'umask 077; cd ~/.local/share/ytclip/youtube && cat > upload.tmp && test "$$(wc -c < upload.tmp)" -eq '"$$(wc -c < "$(COOKIE_FILE)")"' && mv upload.tmp cookies.txt' < "$(COOKIE_FILE)"

# The shell checks these values, so make must not expand them or paste them into
# the recipe.
unexport NAME ACCOUNT
invite-issue: export INVITE_NAME := $(value NAME)
invite-issue: export INVITE_ACCOUNT := $(value ACCOUNT)
invite-issue:
	@test -z "$$INVITE_NAME" || test -z "$$INVITE_ACCOUNT" || { echo 'Set either NAME for a new account or ACCOUNT for an existing one' >&2; exit 1; }
	@case "$$INVITE_NAME$$INVITE_ACCOUNT" in ''|-*|*[!A-Za-z0-9._-]*) echo 'Set NAME to letters, digits, dots, dashes or underscores, or ACCOUNT to an account ID' >&2; exit 1;; esac
	@ssh $(SSH_OPTS) $(HOST) "podman exec ytclip ytclip invite issue $${INVITE_ACCOUNT:+--account }$$INVITE_NAME$$INVITE_ACCOUNT"
