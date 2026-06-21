#!/bin/bash
# Runs once on first MariaDB init (as root). Creates the app database + user and
# its tables, alongside the media (nostrcheck) database created via env vars.
set -euo pipefail

mariadb -uroot -p"${MARIADB_ROOT_PASSWORD}" <<SQL
CREATE DATABASE IF NOT EXISTS \`${APP_DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${APP_DB_USER}'@'%' IDENTIFIED BY '${APP_DB_PASSWORD}';
GRANT ALL PRIVILEGES ON \`${APP_DB_NAME}\`.* TO '${APP_DB_USER}'@'%';
-- the media user may also need to reach its own DB from other hosts
GRANT ALL PRIVILEGES ON \`${MEDIA_DB_NAME}\`.* TO '${MEDIA_DB_USER}'@'%';
FLUSH PRIVILEGES;

USE \`${APP_DB_NAME}\`;

-- NIP-05 registry (replaces the in-memory Map in the frontend server)
CREATE TABLE IF NOT EXISTS nip05 (
  name    VARCHAR(64)  NOT NULL PRIMARY KEY,
  pubkey  CHAR(64)     NOT NULL,
  created BIGINT       NOT NULL
);

-- Access control (managed live from the admin website) ----------------------
CREATE TABLE IF NOT EXISTS allowed_origins (
  origin  VARCHAR(255) NOT NULL PRIMARY KEY,
  created BIGINT       NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  api_key VARCHAR(128) NOT NULL PRIMARY KEY,
  label   VARCHAR(128) NULL,
  created BIGINT       NOT NULL
);
SQL

echo "[db-init] app database '${APP_DB_NAME}' ready"
