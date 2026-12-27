# syntax=docker/dockerfile:1

# The editor, with the core in WebAssembly. It is the same for every architecture.
FROM --platform=$BUILDPLATFORM rust:1-bookworm AS web
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && rustup target add wasm32-unknown-unknown
WORKDIR /src
COPY rust/Cargo.lock rust/Cargo.lock
RUN cargo install --locked wasm-bindgen-cli --version "$(sed -n '/^name = "wasm-bindgen"$/{n;s/version = "\(.*\)"/\1/p}' rust/Cargo.lock)"
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages packages
# Without what is only for the tests, such as the browsers of Playwright.
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci
COPY rust rust
RUN npm run core && npm run build && node rust/notices.mjs THIRD-PARTY.txt

FROM rust:1-bookworm AS program
WORKDIR /src
COPY rust rust
COPY --from=web /src/packages/editor/dist packages/editor/dist
COPY --from=web /src/packages/render/dist packages/render/dist
RUN cd rust && cargo build --release --locked -p onesight-server

# To update an install of the chart: cosign checks who signed the new one, and helm installs it. Built from the module with that version, as in the releases.
FROM golang:1-bookworm AS cosign
ARG COSIGN_VERSION=v3.1.6
RUN CGO_ENABLED=0 GOBIN=/out go install -ldflags="-s -w" "github.com/sigstore/cosign/v3/cmd/cosign@${COSIGN_VERSION}"

FROM debian:bookworm-slim AS helm
ARG HELM_VERSION=v4.3.3
ARG HELM_SHA256_AMD64=6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656
ARG HELM_SHA256_ARM64=4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in amd64) sum="$HELM_SHA256_AMD64" ;; arm64) sum="$HELM_SHA256_ARM64" ;; *) echo "There is no helm for $arch" >&2; exit 1 ;; esac; \
    curl -fsSL --proto '=https' -o /tmp/helm.tar.gz "https://get.helm.sh/helm-${HELM_VERSION}-linux-${arch}.tar.gz"; \
    echo "${sum}  /tmp/helm.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/helm.tar.gz -C /tmp "linux-${arch}/helm"; \
    mkdir /out && mv "/tmp/linux-${arch}/helm" /out/

FROM debian:bookworm-slim
# Chromium takes the screenshots and checks the accessibility. It needs some font for the text of each system.
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home onesight \
    && mkdir /designs && chown onesight /designs
COPY --from=program /src/rust/target/release/onesight /usr/local/bin/onesight
COPY --from=cosign /out/cosign /usr/local/bin/
COPY --from=helm /out/helm /usr/local/bin/
COPY LICENSE-MIT LICENSE-APACHE /usr/share/doc/onesight/
COPY --from=web /src/THIRD-PARTY.txt /usr/share/doc/onesight/
# It listens to the port that Docker publishes: it has to be published only in 127.0.0.1.
ENV ONESIGHT_IN_CONTAINER=1 ONESIGHT_BROWSER=/usr/bin/chromium HOME=/tmp
USER onesight
VOLUME /designs
EXPOSE 4310
ENTRYPOINT ["onesight"]
CMD ["/designs", "--home"]
