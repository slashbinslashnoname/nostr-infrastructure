#!/bin/bash
# Schedule the backup job (busybox crond). BACKUP_CRON e.g. "0 3 * * *".
set -e
echo "${BACKUP_CRON:-0 3 * * *} /backup.sh >> /var/log/backup.log 2>&1" > /etc/crontabs/root
echo "[backup] scheduled: ${BACKUP_CRON:-0 3 * * *}"
touch /var/log/backup.log
crond -f -l 8 &
tail -f /var/log/backup.log
