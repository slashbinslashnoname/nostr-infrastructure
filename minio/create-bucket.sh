#!/bin/sh
# One-shot: create the media bucket and make objects publicly readable (media
# URLs are shared in notes). Idempotent.
set -e
mc alias set local http://storage:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"
mc mb --ignore-existing "local/${MEDIA_BUCKET}"
mc anonymous set download "local/${MEDIA_BUCKET}"
echo "[minio] bucket '${MEDIA_BUCKET}' ready (public read)"
