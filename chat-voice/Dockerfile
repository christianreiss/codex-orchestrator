# Pinned by multi-arch index digest; refreshed by scripts/update-base-images.sh.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
FROM ${PYTHON_IMAGE}
WORKDIR /opt/voice
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chmod=0644 models.json speech.py ear.py server.py selftest.py ./
# Docker hands the owner of these two on to the volumes that are mounted there.
RUN useradd --system --uid 10003 --user-group --no-create-home irisvoice && mkdir -p /models /run/voice && chown irisvoice:irisvoice /models /run/voice
ENV HOME=/tmp
USER 10003:10003
# The models are downloaded on the user's click (docs/chat.md, "Speaking").
CMD ["python", "/opt/voice/server.py"]
