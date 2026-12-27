FROM docker.io/library/rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY server ./server
RUN cargo build --release --locked --bin ytclip

FROM docker.io/library/node:22-bookworm-slim AS node

FROM docker.io/library/debian:bookworm-slim AS runtime
ARG YT_DLP_VERSION=2026.12.12
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv libstdc++6 \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YT_DLP_VERSION}" \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home ytclip
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=build /src/target/release/ytclip /usr/local/bin/ytclip
ENV PATH=/opt/yt-dlp/bin:$PATH LISTEN_ADDR=0.0.0.0:8080
USER ytclip
EXPOSE 8080
CMD ["ytclip"]
