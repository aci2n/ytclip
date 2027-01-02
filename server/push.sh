#!/bin/bash
set -euo pipefail

# make push supplies the same SSH options in RSYNC_RSH and as arguments.
image=$1
host=$2
shift 2
ssh_options=("$@")
started=$SECONDS

mkdir -p server/target
layout=$(mktemp -d server/target/ytclip-push.XXXXXX)
trap 'rm -rf "$layout"' EXIT

printf '\n[2/4] Export %s as an OCI image layout\n' "$image"
step_started=$SECONDS
podman save --format oci-archive "$image" |
    {
        if command -v pv >/dev/null; then
            pv --force --bytes --rate --timer
        else
            cat
        fi
    } |
    tar -x -C "$layout"
printf 'Exported %s in %ss.\n' "$(du -sh "$layout" | cut -f1)" "$((SECONDS - step_started))"

printf '\n[3/4] Sync changed image layers to %s\n' "$host"
step_started=$SECONDS
ssh "${ssh_options[@]}" "$host" 'mkdir -p -m 700 .cache/ytclip/deploy-image'
rsync -rt --checksum --delete-delay --human-readable --info=progress2 --stats \
    "$layout/" "$host:.cache/ytclip/deploy-image/"
printf 'Synced in %ss.\n' "$((SECONDS - step_started))"

printf '\n[4/4] Import %s on %s\n' "$image" "$host"
step_started=$SECONDS
ssh "${ssh_options[@]}" "$host" \
    'bash -o pipefail -c "cd .cache/ytclip/deploy-image && tar -cf - oci-layout index.json blobs | podman load"'
printf 'Imported in %ss.\n' "$((SECONDS - step_started))"
printf 'Image push complete (export, sync and import in %ss).\n' "$((SECONDS - started))"
