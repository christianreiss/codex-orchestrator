# Fleet Advisor: the stack's server-owned host whose only job is `cxx daemon run`.
# python3 runs the bootstrap; git and curl serve the advisor's own tooling.
# Advisor sessions are ordinary daemon sessions; see docs/interface-api.md#fleet-advisor.
# Pinned by multi-arch index digest; refreshed by scripts/update-base-images.sh.
ARG DEBIAN_IMAGE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
FROM ${DEBIAN_IMAGE}

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git python3 python3-pil tini procps \
 && python3 -I -c 'from PIL import Image; assert Image.new("RGB", (4, 3)).crop((1, 0, 3, 3)).size == (2, 3)' \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 --shell /bin/sh advisor \
 && install -d -o advisor -g advisor /work

COPY --chmod=0755 entrypoint.sh /usr/local/bin/advisor-entrypoint
COPY --chmod=0755 bootstrap.py /usr/local/bin/advisor-bootstrap.py

USER advisor
ENV HOME=/home/advisor
WORKDIR /work
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/advisor-entrypoint"]
