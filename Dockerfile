# syntax=docker/dockerfile:1.7
# Node 22 image that builds the API and the admin console and serves both from
# one process. The console is built here and nowhere committed; public/admin in
# git holds only the manual and the error-page assets.
#
# Base images are pinned by multi-arch *index* digest, never by a floating tag:
# a tag is a moving target and two builds of the same commit must produce the
# same tree. `scripts/update-base-images.sh` refreshes the digests in one place,
# and `api/test/unit/ops/container-build-contract.test.ts` fails the suite if a
# FROM loses its pin, an install stops using `npm ci`, or the runtime stage
# forgets to drop root.
ARG NODE_IMAGE=node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

# The admin console. `npm run build` writes to ../public/admin, which holds only
# its output here: the manual is copied in the runtime stage, so editing an
# article does not rebuild the console.
FROM ${NODE_IMAGE} AS frontend-build
WORKDIR /app/frontend
# .npmrc carries legacy-peer-deps; without it npm ci rejects the lockfile.
COPY frontend/package.json frontend/package-lock.json frontend/.npmrc ./
RUN npm ci --no-audit --no-fund
# The console imports the shared vocabularies (agent states, status terms); frontend/src/lib/docker-build-inputs.test.ts holds this list against its imports.
COPY docs/contracts/agent-states.json docs/contracts/status-terms.json /app/docs/contracts/
# The console imports the account rules from the API's import-free module.
COPY api/src/services/account-view.ts /app/api/src/services/account-view.ts
COPY frontend ./
RUN npm run build && touch /console-built

FROM ${NODE_IMAGE} AS build
WORKDIR /app/api
# Toolchain for any dependency without a prebuilt binding. It stays in this
# stage; the runtime image never gets a compiler.
RUN apk add --no-cache python3 make g++ libc6-compat
# Lockfile first so a source-only change reuses the install layer. `npm ci`
# fails outright when package-lock.json is missing or out of step with
# package.json — which is the point: an image must not silently re-resolve
# semver ranges into a tree nobody tested.
COPY api/package.json api/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY api ./
# Makes the typecheck wait for the console build. Side by side they need about
# 4 GB of memory, one after the other under 3 GB. The file is always empty, so a
# console change does not invalidate the typecheck.
COPY --from=frontend-build /console-built /console-built
RUN npm run typecheck
# Everything below feeds the Chatty knowledge bundle, so a documentation change
# reruns the bundling but neither the install nor the typecheck.
COPY docs /app/docs
COPY public/admin/manual /app/public/admin/manual
COPY README.md /app/README.md
COPY wrappers/README.md /app/wrappers/README.md
COPY runner/README.md /app/runner/README.md
# Declared last: a build argument invalidates every RUN that follows it, and the
# commit is different on each deploy.
ARG ORCHESTRATOR_BUILD_COMMIT
ARG ORCHESTRATOR_BUILD_DIRTY=true
RUN ORCHESTRATOR_BUILD_COMMIT="$ORCHESTRATOR_BUILD_COMMIT" ORCHESTRATOR_BUILD_DIRTY="$ORCHESTRATOR_BUILD_DIRTY" npm run build

# The build emits dist/package.json and dist/package-lock.json holding the exact
# closure of the specifiers esbuild left external. Installing from that pair is
# the whole production dependency tree — no dev packages, no re-resolution.
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
RUN apk add --no-cache python3 make g++ libc6-compat
COPY --from=build /app/api/dist/package.json /app/api/dist/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
# tini reaps zombies under PID 1; libc6-compat backs the glibc-built native
# addons; util-linux supplies the shared-storage ownership lock.
RUN apk add --no-cache tini libc6-compat util-linux \
    && addgroup -g 10001 -S app \
    && adduser -u 10001 -S -G app -H -s /sbin/nologin app
WORKDIR /app/api/dist
# Owned by root and readable by app: the process must never be able to rewrite
# its own code, and the compose service mounts the filesystem read-only anyway.
COPY --from=build --chown=root:root /app/api/dist ./
COPY --from=prod-deps --chown=root:root /app/node_modules ./node_modules
COPY --from=frontend-build --chown=root:root /app/public/admin /app/public/admin
# Manual and error-page assets; .dockerignore keeps a local console build out.
COPY --chown=root:root public /app/public
# Restricted checkout umasks must not hide immutable runtime artifacts.
# Preserve ownership and write protection; grant only read/traverse access.
RUN chmod -R a+rX /app/api/dist /app/public
ENV STATIC_ROOT=/app/public/admin
ENV LISTEN_HOST=0.0.0.0
ENV LISTEN_PORT=8080
# Fixed, unprivileged, and numeric so the value survives a base-image rebuild
# and so `DATA_ROOT` on the host can be chowned to something specific.
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O - http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
