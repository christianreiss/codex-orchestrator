# Pinned by multi-arch index digest; refreshed by scripts/update-base-images.sh.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
FROM ${NODE_IMAGE} AS build
WORKDIR /opt/slop
# Pinned slop-detector source (see vendor/VENDOR.md); only scan/report/rubric run here.
COPY vendor/slop-detector/package.json vendor/slop-detector/package-lock.json vendor/slop-detector/tsconfig.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --no-audit --no-fund
COPY vendor/slop-detector/src ./src
RUN npx tsc && npm prune --omit=dev

FROM ${NODE_IMAGE}
WORKDIR /opt/slop
COPY --from=build /opt/slop/node_modules ./node_modules
COPY --from=build /opt/slop/dist ./dist
COPY --chmod=0644 vendor/slop-detector/package.json vendor/slop-detector/0*.md ./
COPY --chmod=0644 worker.mjs ./
ENV DATA_ROOT=/app/storage SLOP_HOME=/opt/slop PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 HOME=/tmp
USER 10001:10001
RUN node --check worker.mjs && node dist/cli.js rubric >/dev/null && cat package.json 0*.md >/dev/null
CMD ["node", "/opt/slop/worker.mjs"]
