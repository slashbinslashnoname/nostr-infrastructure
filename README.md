# nostr-infrastructure

Self-hosted backend for the **nostr-core** frontend: a relay, NIP-96 media
hosting + object storage, a cache, a database, a fast indexer + full-text search,
ML spam filtering (HuggingFace DistilBERT), rate limiting, an admin website for
access control, TLS, and backups.

## Services

| Service | What | Default URL |
|---|---|---|
| `relay` | strfry nostr relay + WoT/spam **write-policy** | `ws://localhost:7777` |
| `db` | MariaDB (media + app schemas) | `localhost:3306` |
| `cache` | Redis (rate-limit, OG cache, WoT set, counts) | `localhost:6379` |
| `storage` | MinIO (S3 object storage) | console `http://localhost:9001` |
| `media` | nostrcheck-server (NIP-96/NIP-98) → MinIO | `http://localhost:3001` |
| `spam-ml` | DistilBERT classifier (`newreyy/spam-detection-distilbert-v1`) | `http://localhost:8000` |
| `indexer` | ingest → search/counts/feed API + **admin site** + access-controlled `/relay` proxy | `http://localhost:8080` |
| `search` | Meilisearch | `http://localhost:7700` |
| `caddy` *(profile `tls`)* | HTTPS reverse proxy | `:80/:443` |
| `backup` *(profile `backup`)* | scheduled MariaDB + MinIO backups | — |

## Quick start (local/dev)

```bash
cp .env.example .env        # then edit secrets
docker compose up -d        # core stack (no TLS, no backups)
docker compose ps
```

Point the frontend at it — in `nostr-core/.env.local`:

```
NEXT_PUBLIC_NIP96_ENDPOINT=http://localhost:3001/api/v2/media
NEXT_PUBLIC_DEFAULT_RELAYS=ws://localhost:7777
NEXT_PUBLIC_INDEXER_URL=http://localhost:8080
NEXT_PUBLIC_INDEXER_API_KEY=<an API key from the admin site>
REDIS_URL=redis://:<REDIS_PASSWORD>@localhost:6379/0
MARIADB_URL=mysql://<APP_DB_USER>:<APP_DB_PASSWORD>@localhost:3306/<APP_DB_NAME>
```

## Access control (which websites/keys may use the relay + API)

Open the **admin site** at `http://localhost:8080/admin`, unlock with
`ADMIN_TOKEN`, then manage:
- **Allowed websites (Origins)** — enforced on the indexer API (CORS) and the
  access-controlled relay proxy `ws(s)://<api>/relay`.
- **API keys** — required to call the indexer API and the `/relay` proxy.

Both are seeded from `ALLOWED_ORIGINS` / `API_KEYS` in `.env` on first run, then
managed live (stored in MariaDB). To restrict the relay to *your* website only,
point the frontend at the indexer proxy `wss://api.$DOMAIN/relay?apikey=…` rather
than the open `relay.$DOMAIN`.

## Spam filtering

`spam-ml` serves the DistilBERT model (`SPAM_MODEL`, default
`newreyy/spam-detection-distilbert-v1`); the relay write-policy
(`strfry/policy.py`) rejects spam at ingest, so feeds stay clean. Inference is
CPU-only — no GPU required.

To use a **custom fine-tuned** model: train it elsewhere (e.g. on a GPU), copy the
saved model dir into the `models` volume at `spam/current`, then hot-load it:

```bash
docker cp ./my-model/. nostr-infrastructure-spam-ml-1:/models/spam/current
curl -X POST http://localhost:8000/reload
```

## Web of Trust (sybil resistance)

Set `WOT_MODE=hops`, `OPERATOR_PUBKEYS=<hex,...>`, `WOT_HOPS=2`. The indexer
computes the trust set into Redis; the relay then only accepts writes from
pubkeys within N hops of the operators (plus identity/discovery kinds).

## TLS (production)

```bash
# set DOMAIN + ACME_EMAIL in .env, point relay/media/api subdomains' DNS at the host
docker compose --profile tls up -d
```

## Backups

```bash
docker compose --profile backup up -d      # scheduled by BACKUP_CRON → ./backups
./scripts/restore.sh db backups/db-XXXX.sql.gz
./scripts/restore.sh minio
```

## Notes

- `nostrcheck-server` manages its own config in the `nostrcheck-config` volume on
  first run; see `nostrcheck/local.json.sample` and the project wiki to wire it to
  `db` / `cache` / `storage` (MinIO) for your image version.
- All secrets in `.env.example` are **dev defaults — change them for production.**
- Meilisearch and the relay LMDB are reconstructable (the indexer re-indexes; the
  relay re-syncs), so backups focus on MariaDB + MinIO.
