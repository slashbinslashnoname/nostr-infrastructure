#!/usr/bin/env bash
# Restore data produced by the `backup` service (./backups).
#
#   ./scripts/restore.sh db      backups/db-YYYYMMDD-HHMMSS.sql.gz
#   ./scripts/restore.sh minio                       # mirror ./backups/minio back into MinIO
#   ./scripts/restore.sh strfry  backups/strfry-YYYYMMDD-HHMMSS.tar.gz
#
# Run from the nostr-infrastructure folder with the stack up. Loads .env.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a

cmd=${1:-}; file=${2:-}
case "$cmd" in
  db)
    [ -f "$file" ] || { echo "usage: restore.sh db <file.sql.gz>"; exit 1; }
    echo "Restoring MariaDB from $file ..."
    gunzip -c "$file" | docker compose exec -T db mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"
    echo "Done."
    ;;
  minio)
    echo "Mirroring ./backups/minio/$MEDIA_BUCKET back into MinIO ..."
    docker compose run --rm --entrypoint sh storage-init -c "
      mc alias set local http://storage:9000 \"$MINIO_ROOT_USER\" \"$MINIO_ROOT_PASSWORD\" &&
      mc mirror --overwrite /backups/minio/$MEDIA_BUCKET local/$MEDIA_BUCKET" \
      || echo "Tip: ensure ./backups is mounted; otherwise use 'mc mirror' from the host."
    echo "Done."
    ;;
  strfry)
    [ -f "$file" ] || { echo "usage: restore.sh strfry <tar.gz>"; exit 1; }
    echo "Restoring strfry LMDB from $file (stops relay) ..."
    docker compose stop relay
    docker run --rm -v nostr-infrastructure_strfry-db:/db -v "$PWD:/host" alpine \
      sh -c "rm -rf /db/* && tar xzf /host/$file -C /db"
    docker compose start relay
    echo "Done."
    ;;
  *)
    echo "usage: restore.sh {db <file>|minio|strfry <file>}"; exit 1;;
esac
