# Pinned by multi-arch index digest; refreshed by scripts/update-base-images.sh.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
FROM ${NODE_IMAGE} AS preview
WORKDIR /preview
COPY preview/package.json preview/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY preview/build.mjs ./

FROM ${PYTHON_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends \
      libreoffice-calc libreoffice-impress libreoffice-writer pandoc poppler-utils zip unzip \
      fonts-dejavu-core fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/sandbox
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=preview /usr/local/bin/node /usr/local/bin/node
COPY --from=preview /preview ./preview
COPY --chmod=0644 supervisor.py tasks.py selftest.py ./
COPY --chmod=0755 soffice /usr/local/bin/soffice
RUN ln -s soffice /usr/local/bin/libreoffice
# The font list is built once here; a job starts with a copy of it.
RUN MPLCONFIGDIR=/opt/sandbox/mpl python -c "import matplotlib.pyplot" && chmod -R a+rX /opt/sandbox/mpl && mkdir -p /jobs /run/sandbox
RUN for id in $(seq 20000 20999); do echo "job$id:x:$id:$id::/nonexistent:/bin/bash" >> /etc/passwd; echo "job$id:x:$id:" >> /etc/group; done
# The supervisor keeps the few rights it needs to give every job a user of its own
# (docker-compose.yml, cap_add); a job has none.
CMD ["python", "-I", "/opt/sandbox/supervisor.py"]
