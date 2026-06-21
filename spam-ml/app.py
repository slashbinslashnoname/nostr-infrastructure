"""
Spam classifier microservice.

Loads a DistilBERT text-classification model — a fine-tuned model at
$MODELS_DIR/spam/current if present (train it elsewhere on a GPU and drop it in),
otherwise the HuggingFace base model $SPAM_MODEL
(default: newreyy/spam-detection-distilbert-v1). Inference is CPU-only. Exposes:

  POST /classify {"text": "..."}  -> {"spam": bool, "score": <P(spam)>, "label": str}
  POST /reload                    -> reloads the model (after a training run)
  GET  /health                    -> {"status": "ok", "source": "..."}
"""
import os
import threading

import torch
import torch.nn.functional as F
from fastapi import FastAPI
from pydantic import BaseModel
from transformers import AutoModelForSequenceClassification, AutoTokenizer

BASE_MODEL = os.environ.get("SPAM_MODEL", "newreyy/spam-detection-distilbert-v1")
THRESHOLD = float(os.environ.get("SPAM_THRESHOLD", "0.8"))
MODELS_DIR = os.environ.get("MODELS_DIR", "/models")
CURRENT = os.path.join(MODELS_DIR, "spam", "current")

app = FastAPI(title="nostr spam-ml")
_lock = threading.Lock()
_state = {"tok": None, "model": None, "spam_idx": 1, "source": None}


def _source() -> str:
    return CURRENT if os.path.isdir(CURRENT) else BASE_MODEL


def _spam_index(model) -> int:
    """Find the class index that means 'spam' from the model's label map."""
    id2label = getattr(model.config, "id2label", {}) or {}
    for idx, label in id2label.items():
        if "spam" in str(label).lower():
            return int(idx)
    # Common binary convention: LABEL_1 / index 1 is the positive (spam) class.
    return 1 if model.config.num_labels > 1 else 0


def load():
    src = _source()
    tok = AutoTokenizer.from_pretrained(src)
    model = AutoModelForSequenceClassification.from_pretrained(src)
    model.eval()
    with _lock:
        _state.update(tok=tok, model=model, spam_idx=_spam_index(model), source=src)
    print(f"[spam-ml] loaded model from {src}")


@app.on_event("startup")
def _startup():
    load()


class ClassifyIn(BaseModel):
    text: str


@app.post("/classify")
def classify(body: ClassifyIn):
    text = (body.text or "").strip()
    if not text:
        return {"spam": False, "score": 0.0, "label": "empty"}
    with _lock:
        tok, model, spam_idx = _state["tok"], _state["model"], _state["spam_idx"]
    inputs = tok(text, return_tensors="pt", truncation=True, max_length=256)
    with torch.no_grad():
        probs = F.softmax(model(**inputs).logits, dim=-1)[0]
    score = float(probs[spam_idx])
    label = str(model.config.id2label.get(int(probs.argmax()), "unknown"))
    return {"spam": score >= THRESHOLD, "score": score, "label": label}


@app.post("/reload")
def reload_model():
    load()
    return {"status": "reloaded", "source": _state["source"]}


@app.get("/health")
def health():
    ready = _state["model"] is not None
    return {"status": "ok" if ready else "loading", "source": _state["source"]}
