FROM alpine:3.20
RUN apk add --no-cache bash mariadb-client mariadb-connector-c curl gzip tar tzdata \
 && ARCH=$(uname -m) \
 && case "$ARCH" in x86_64) MC=linux-amd64 ;; aarch64) MC=linux-arm64 ;; *) MC=linux-amd64 ;; esac \
 && curl -fsSL "https://dl.min.io/client/mc/release/$MC/mc" -o /usr/local/bin/mc \
 && chmod +x /usr/local/bin/mc
COPY backup.sh /backup.sh
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /backup.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
