FROM python:3.11-slim

ENV PIP_NO_CACHE_DIR=1 \
    HF_HOME=/hf-cache \
    PYTHONUNBUFFERED=1

WORKDIR /app

# CPU-only torch keeps the image smaller; transformers loads the DistilBERT model.
RUN pip install --index-url https://download.pytorch.org/whl/cpu torch==2.5.* \
 && pip install fastapi==0.115.* "uvicorn[standard]==0.32.*" transformers==4.46.*

COPY app.py .

EXPOSE 8000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
