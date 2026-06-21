# strfry relay + a python3 write-policy plugin (spam classifier + Web of Trust).
FROM ghcr.io/hoytech/strfry:latest

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages redis requests \
 && rm -rf /var/lib/apt/lists/*

# Baked in (not bind-mounted) so it keeps its executable bit.
COPY policy.py /app/policy.py
RUN chmod +x /app/policy.py

# Base image already exposes 7777 and runs `strfry relay` against /etc/strfry.conf
