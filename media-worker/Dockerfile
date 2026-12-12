# Pinned by multi-arch index digest; refreshed by scripts/update-base-images.sh.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
FROM ${PYTHON_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /worker
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# Model is baked into the image, so processing never downloads user media or models.
RUN python -c "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-small', revision='536b0662742c02347bc0e980a01041f333bce120', local_dir='/models/small')"
COPY --chmod=0644 worker.py job_events.py .
ENV DATA_ROOT=/app/storage WHISPER_MODEL_PATH=/models/small HF_HUB_OFFLINE=1
USER 10001:10001
RUN python -c "import worker, job_events"
CMD ["python", "worker.py"]
