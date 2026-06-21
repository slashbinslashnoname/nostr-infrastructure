#!/usr/bin/env python3
"""
strfry write-policy plugin: reject spam (DistilBERT via spam-ml) and, optionally,
events from pubkeys outside the operator's Web of Trust.

Protocol (NIP / strfry): one JSON message per line on stdin; reply one JSON line
per message: {"id": <event id>, "action": "accept"|"reject", "msg": <reason>}.

Design choices:
  - Fails OPEN on any internal error (classifier/redis down) unless WOT_FAIL=closed
    — a broken sidecar must not take the relay offline.
  - Metadata/contacts (kinds 0, 3) always pass so new users can join the graph.
  - Spam results are memoised in Redis by event id to avoid re-classifying.
"""
import json
import os
import sys

SPAM_URL = os.environ.get("SPAM_ML_URL", "http://spam-ml:8000")
SPAM_THRESHOLD = float(os.environ.get("SPAM_THRESHOLD", "0.8"))
REDIS_URL = os.environ.get("REDIS_URL", "")
WOT_MODE = os.environ.get("WOT_MODE", "off")
WOT_FAIL = os.environ.get("WOT_FAIL", "open")  # open | closed

TEXT_KINDS = {1, 1111, 54, 30023}  # kinds whose content we spam-check
BOOTSTRAP_KINDS = {0, 3, 10002, 10050}  # always allow (identity / discovery)

try:
    import redis  # type: ignore
    _r = redis.Redis.from_url(REDIS_URL) if REDIS_URL else None
except Exception:
    _r = None

try:
    import requests  # type: ignore
except Exception:
    requests = None


def _accept(eid, msg=""):
    return {"id": eid, "action": "accept", "msg": msg}


def _reject(eid, msg):
    return {"id": eid, "action": "reject", "msg": msg}


def is_spam(event_id, text):
    """True if the classifier flags this text. Memoised in Redis; fail-open."""
    if not text.strip() or requests is None:
        return False
    cache_key = f"spam:{event_id}"
    if _r is not None:
        try:
            cached = _r.get(cache_key)
            if cached is not None:
                return cached == b"1"
        except Exception:
            pass
    try:
        resp = requests.post(f"{SPAM_URL}/classify", json={"text": text}, timeout=2.5)
        data = resp.json()
        spam = bool(data.get("spam")) or float(data.get("score", 0)) >= SPAM_THRESHOLD
    except Exception:
        return False  # fail open
    if _r is not None:
        try:
            _r.set(cache_key, b"1" if spam else b"0", ex=86400)
        except Exception:
            pass
    return spam


def in_wot(pubkey):
    """Membership in the operator's trust set (maintained by the indexer)."""
    if WOT_MODE == "off":
        return True
    if _r is None:
        return WOT_FAIL == "open"
    try:
        return bool(_r.sismember("wot:allow", pubkey))
    except Exception:
        return WOT_FAIL == "open"


def decide(event):
    eid = event.get("id", "")
    kind = event.get("kind", 1)
    pubkey = event.get("pubkey", "")
    content = event.get("content", "") or ""

    if kind in BOOTSTRAP_KINDS:
        return _accept(eid)

    if WOT_MODE != "off" and not in_wot(pubkey):
        return _reject(eid, "blocked: author not in web of trust")

    if kind in TEXT_KINDS and is_spam(eid, content):
        return _reject(eid, "blocked: classified as spam")

    return _accept(eid)


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
            event = msg.get("event", {})
            out = decide(event)
        except Exception:
            # Never crash the relay's ingest loop.
            out = {"id": "", "action": "accept", "msg": ""}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
