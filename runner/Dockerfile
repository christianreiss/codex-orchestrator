# syntax=docker/dockerfile:1.7
# Auth-runner image: FastAPI plus all four engine CLIs.
#
# Every layer here fails closed. An image that builds without one of the four
# CLIs is worse than a build error — it boots, answers /health, and reports a
# multi-engine runner that silently cannot verify part of the fleet's credentials.
# Base pinned by multi-arch index digest; `scripts/update-base-images.sh`
# refreshes it, `runner/test_dockerfile_claims.py` holds the rules.
ARG PYTHON_IMAGE=python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
FROM ${PYTHON_IMAGE}

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl jq ca-certificates unzip xz-utils \
    && rm -rf /var/lib/apt/lists/*

# --- Codex CLI (multi-arch, checksum-verified) ---
# Keep in step with the fleet's codex target: the probe must run the same
# model catalog as real hosts. 0.154.0 rejects gpt-6.1-sol with ChatGPT
# credentials while 0.162.1 serves it. Binary-only healthchecks cannot detect
# this provider/model incompatibility.
#
# The SHA256s are the release assets' published digests. A tag can be moved;
# a digest cannot, so the download is verified before anything is unpacked.
ARG CODEX_TAG=rust-v0.180.0
ARG CODEX_VERSION=0.180.0
ARG CODEX_ASSET_AMD64=codex-x86_64-unknown-linux-musl.tar.gz
ARG CODEX_ASSET_ARM64=codex-aarch64-unknown-linux-musl.tar.gz
ARG CODEX_SHA256_AMD64=5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008
ARG CODEX_SHA256_ARM64=4ed8e88d543f90fb5d695303f739f3ec50a515cf1d8cf04f6c24e3d5c9b7409c
ARG TARGETARCH
RUN set -euo pipefail; \
    arch="${TARGETARCH:-amd64}"; \
    case "$arch" in \
      amd64) asset="$CODEX_ASSET_AMD64"; sha="$CODEX_SHA256_AMD64" ;; \
      arm64) asset="$CODEX_ASSET_ARM64"; sha="$CODEX_SHA256_ARM64" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    url="https://github.com/openai/codex/releases/download/${CODEX_TAG}/${asset}"; \
    curl -fsSL "$url" -o /tmp/codex.tar.gz; \
    echo "${sha}  /tmp/codex.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/codex.tar.gz -C /usr/local/bin; \
    mv "/usr/local/bin/${asset%.tar.gz}" /usr/local/bin/codex; \
    chmod +x /usr/local/bin/codex; \
    rm -f /tmp/codex.tar.gz; \
    installed="$(codex --version)"; \
    case "$installed" in \
      *"$CODEX_VERSION"*) ;; \
      *) echo "codex reports '$installed', expected ${CODEX_VERSION}" >&2; exit 1 ;; \
    esac

# --- Node.js (checksum-verified against the release SHASUMS) ---
ARG NODE_VERSION=22.24.0
ARG NODE_SHA256_AMD64=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
ARG NODE_SHA256_ARM64=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152
RUN set -euo pipefail; \
    arch="${TARGETARCH:-amd64}"; \
    case "$arch" in \
      amd64) node_arch="x64"; sha="$NODE_SHA256_AMD64" ;; \
      arm64) node_arch="arm64"; sha="$NODE_SHA256_ARM64" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    archive="node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${archive}" -o "/tmp/${archive}"; \
    echo "${sha}  /tmp/${archive}" | sha256sum -c -; \
    tar -xJf "/tmp/${archive}" --strip-components=1 -C /usr/local; \
    rm -f "/tmp/${archive}"; \
    test "$(node --version)" = "v${NODE_VERSION}"; \
    npm --version

# --- Claude Code CLI (exact latest-normal release, verified) ---
# npm `latest` (and `next`) as of 2026-12-25 (published 2026-12-24); vendor `stable` is 2.1.352.
# Claude Opus 5.6 / Sonnet 5.6 need Claude Code >= 2.1.354.
# No `|| true`. The previous form installed whatever npm served that minute and
# swallowed the failure, so a registry hiccup produced an image that claimed
# dual-engine readiness with no `claude` on PATH at all.
#
# The SHA256s are the native binaries of the glibc platform packages
# (@anthropic-ai/claude-code-linux-x64 / -linux-arm64) for exactly this
# version; npm's postinstall hard-links or copies that binary to the `claude`
# entry unchanged. The check runs after npm, so it detects a substituted
# binary and fails the build; it does not stop the postinstall from running.
ARG CLAUDE_CODE_VERSION=2.1.358
ARG CLAUDE_CODE_SHA256_AMD64=b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5
ARG CLAUDE_CODE_SHA256_ARM64=8e28298e689f84b8fbe66f09ecf9acade601a50383a2bf4631bb33dd1c21c401
RUN set -euo pipefail; \
    case "${TARGETARCH:-amd64}" in \
      amd64) sha="$CLAUDE_CODE_SHA256_AMD64" ;; \
      arm64) sha="$CLAUDE_CODE_SHA256_ARM64" ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; \
    command -v claude >/dev/null || { echo "claude not on PATH after install" >&2; exit 1; }; \
    binary="$(readlink -f "$(command -v claude)")"; \
    actual="$(sha256sum "$binary" | cut -d' ' -f1)"; \
    [ "$actual" = "$sha" ] || { echo "claude binary sha256 $actual, expected $sha" >&2; exit 1; }; \
    installed="$(claude --version)"; \
    case "$installed" in \
      "$CLAUDE_CODE_VERSION (Claude Code)") ;; \
      *) echo "claude reports '$installed', expected ${CLAUDE_CODE_VERSION}" >&2; exit 1 ;; \
    esac; \
    npm cache clean --force

WORKDIR /app

# Official Grok native npm artifact, pinned by version AND sha512 integrity.
# Extract only package/bin/grok.br; Node's built-in Brotli avoids installers.
COPY install-grok.mjs /tmp/install-grok.mjs
ARG GROK_VERSION=1.0.116
RUN set -eu; GROK_VERSION="${GROK_VERSION}" node /tmp/install-grok.mjs "${TARGETARCH:-amd64}"; \
    grok --version | grep -F "grok ${GROK_VERSION} "; \
    rm /tmp/install-grok.mjs

# Kimi Code native binary; install-kimi.sh pins its SHA-256 per architecture.
COPY install-kimi.sh /tmp/install-kimi.sh
ARG KIMI_VERSION=2.11.0
RUN KIMI_VERSION="${KIMI_VERSION}" sh /tmp/install-kimi.sh "${TARGETARCH:-amd64}" \
    && rm /tmp/install-kimi.sh

COPY requirements.txt requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

# Runtime code belongs to root and must remain readable in a private checkout.
COPY --chmod=0644 app.py assist.py claude.py codex.py engine_env.py engines.py no_tools.py probe_no_tools.py probe_chat.py runner_engines.py grok.py kimi.py images.py network_policy.py chatty.py exec_process.py oauth_refresh.py login_app.py login_adapters.py websearch.py claude_stream.py chat_app.py chat_turn.py chat_engines.py chat_claude.py chat_codex.py chat_grok.py chat_kimi.py chat_process.py chat_events.py chat_mcp.py chat_warm.py chat_sessions.py chat_attachments.py chat_extract.py chat_fetch.py /app/
COPY --chmod=0755 entrypoint.sh /app/
# The pinned Codex's model catalog without tools; also fails the build when a
# new pin no longer knows one of the switches.
RUN HOME=/tmp/codex-models python no_tools.py write-codex-models \
    && rm -rf /tmp/codex-models && chmod 0644 codex-models.json

# The versions the image was built with, so /health can report what it actually
# ships instead of re-shelling out to four CLIs on every probe.
ENV RUNNER_CODEX_VERSION=${CODEX_VERSION}
ENV RUNNER_CLAUDE_VERSION=${CLAUDE_CODE_VERSION}
ENV RUNNER_GROK_VERSION=${GROK_VERSION}
ENV RUNNER_KIMI_VERSION=${KIMI_VERSION}
# All four engines are present by construction, so the runner must refuse to
# start if any binary went missing between build and boot.
ENV RUNNER_REQUIRED_ENGINES=codex,claude,grok,kimi
ENV PYTHONUNBUFFERED=1
ENV RUNNER_HOME_PARENT=/dev/shm
# A new `chat_sessions` volume takes its owner from this directory.
RUN install -d -o nobody -g nogroup -m 0700 /sessions
USER nobody
RUN test -r /app/entrypoint.sh && test -x /app/entrypoint.sh && python -c "import app, login_app" && python -c "import chat_app, chat_claude, chat_codex, chat_grok, chat_kimi, pypdf"
EXPOSE 8080

ENTRYPOINT ["/app/entrypoint.sh"]
