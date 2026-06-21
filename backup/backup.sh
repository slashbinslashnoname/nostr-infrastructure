#!/bin/bash
# Backs up the irreplaceable data: MariaDB (NIP-05 / labels / access control) and
# the MinIO media bucket. strfry's LMDB is archived as a bonus (the relay also
# re-syncs from the network); Meilisearch is omitted (the indexer rebuilds it).
set -euo pipefail
TS=$(date +%Y%m%d-%H%M%S)
OUT=/backups
mkdir -p "$OUT/minio"

echo "[backup] $TS — MariaDB"
mariadb-dump -h db -uroot -p"$MARIADB_ROOT_PASSWORD" --all-databases --single-transaction \
  | gzip > "$OUT/db-$TS.sql.gz"

echo "[backup] $TS — MinIO bucket '$MEDIA_BUCKET'"
mc alias set src "http://storage:9000" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc mirror --overwrite --remove "src/$MEDIA_BUCKET" "$OUT/minio/$MEDIA_BUCKET"

if [ -d /data/strfry ]; then
  echo "[backup] $TS — strfry LMDB"
  tar czf "$OUT/strfry-$TS.tar.gz" -C /data/strfry . || true
fi

# Optional offsite mirror
if [ -n "${BACKUP_S3_ENDPOINT:-}" ]; then
  echo "[backup] $TS — offsite mirror"
  mc alias set off "$BACKUP_S3_ENDPOINT" "$BACKUP_S3_ACCESS_KEY" "$BACKUP_S3_SECRET_KEY" >/dev/null
  mc mirror --overwrite "$OUT" "off/$BACKUP_S3_BUCKET"
fi

echo "[backup] retention: deleting > ${BACKUP_RETENTION_DAYS}d"
find "$OUT" -maxdepth 1 -type f -mtime +"${BACKUP_RETENTION_DAYS:-7}" -delete || true
echo "[backup] done $TS"
