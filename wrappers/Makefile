# Codex Orchestrator wrapper bakery v2 — build, test, lint, release targets.
SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c

VERSION ?= 0.9.245
COMMIT  ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
DATE    ?= $(shell date -u +%Y-%m-%dT%H:%M:%SZ)

# Release builds stage locally by default. Publishing into the live served
# store is a separate, explicit target with immutable-version validation.
OUTROOT ?= bin/release
PUBLISH_ROOT ?= ../storage/wrapper/v2/bin

GO ?= go
PYTHON ?= python3
# gofmt output and staticcheck findings change between Go releases, so format
# and lint always use the toolchain pinned in go.mod, whatever Go is installed.
# The go command fetches it once. A bare gofmt ignores GOTOOLCHAIN, hence the
# call by path.
GO_PIN := $(shell awk '$$1 == "go" { print $$2; exit }' cxx/go.mod)
PINNED_GO := GOTOOLCHAIN=go$(GO_PIN) $(GO)
STATICCHECK_VERSION := 2025.1.1
GO_TEST_EXEC := -exec='sh "$(CURDIR)/scripts/go-test-home.sh"'
# The parallel tests mostly wait for child processes, not for the CPU.
GO_TEST_FLAGS ?= -parallel 8
LDFLAGS := -s -w \
	-X 'main.Version=$(VERSION)' \
	-X 'main.Commit=$(COMMIT)' \
	-X 'main.BuildDate=$(DATE)'

# Fresh installations pass an environment-local public key here. The key is
# base64 encoded so it survives make/shell/ldflags parsing without touching
# the tracked internal/signing/pubkey.pem fallback used by release CI.
ifneq ($(strip $(PUBLIC_KEY_FILE)),)
PUBLIC_KEY_B64 := $(shell base64 -w0 "$(PUBLIC_KEY_FILE)" 2>/dev/null || base64 "$(PUBLIC_KEY_FILE)" | tr -d '\n')
LDFLAGS += -X 'github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing.buildPublicKeyB64=$(PUBLIC_KEY_B64)'
endif

# Platform matrix kept in sync with .github/workflows/wrappers.yml.
PLATFORMS := linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 freebsd/amd64

.PHONY: all build cxx cxx-traced cdx clx cgx ckx terminal-preview test-terminal test test-race test-traced fmt fmt-check lint vet windows-check darwin-check clean release publish-release pubkey

all: cxx

build: cxx

cxx:
	cd cxx && $(GO) build -trimpath -ldflags="$(LDFLAGS)" -o ../bin/cxx ./cmd/cxx

# Opt-in OpenTelemetry build, for a developer or a host that actually wants
# spans. Deliberately a separate target and a separate output name: `cxx`,
# `release` and the CI build/release jobs stay untagged, because the fleet
# artifact is auto-distributed to every host and the SDK costs it ~7 MB. A
# binary built without the tag cannot trace, whatever CXX_OTEL_TRACES_ENABLED
# says. See docs/wrapper-v2-architecture.md.
cxx-traced:
	cd cxx && $(GO) build -tags cxx_otel -trimpath -ldflags="$(LDFLAGS)" -o ../bin/cxx-traced ./cmd/cxx

# Compatibility build targets intentionally converge on the same artifact.
cdx clx cgx ckx: cxx

terminal-preview:
	cd cxx && $(GO) build -o ../bin/terminal-preview ./cmd/terminal-preview

test-terminal: terminal-preview
	PYTHONDONTWRITEBYTECODE=1 $(PYTHON) scripts/check-terminal-ui.py --binary bin/terminal-preview

test:
	cd cxx && $(GO) test $(GO_TEST_FLAGS) $(GO_TEST_EXEC) ./...
	PYTHONDONTWRITEBYTECODE=1 $(PYTHON) scripts/test-merge-manifest.py
	PYTHONDONTWRITEBYTECODE=1 $(PYTHON) scripts/test-publish-release.py

test-race:
	cd cxx && $(GO) test $(GO_TEST_FLAGS) $(GO_TEST_EXEC) -race ./...

# The tracing egress guard and the span-hygiene tests only build under the tag,
# so `test` alone never executes them. CI runs both targets. The tag changes one
# package; tests run for it and for every package that links it, the rest would
# only repeat `test`.
TRACING_PKG := github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/observability/tracing
TRACED_FILTER := {{$$p := .ImportPath}}{{if eq $$p "$(TRACING_PKG)"}}{{$$p}}{{end}}{{range .Deps}}{{if eq . "$(TRACING_PKG)"}}{{$$p}}{{end}}{{end}}
test-traced:
	cd cxx && $(GO) vet -tags cxx_otel ./...
	@cd cxx; pkgs="$$($(GO) list -tags cxx_otel -f '$(TRACED_FILTER)' ./...)"; \
	[ -n "$$pkgs" ] || { echo "no package links $(TRACING_PKG)" >&2; exit 1; }; \
	set -x; $(GO) test $(GO_TEST_FLAGS) $(GO_TEST_EXEC) -tags cxx_otel $$pkgs

fmt:
	@goroot="$$($(PINNED_GO) env GOROOT)"; cd cxx; "$$goroot/bin/gofmt" -w .

fmt-check:
	@goroot="$$($(PINNED_GO) env GOROOT)"; cd cxx; \
	unformatted="$$("$$goroot/bin/gofmt" -l .)"; \
	if [ -n "$$unformatted" ]; then \
		echo "not formatted with go$(GO_PIN); run 'make fmt':" >&2; \
		echo "$$unformatted" >&2; \
		exit 1; \
	fi

# Waivers live in cxx/staticcheck.conf with their reasons.
lint:
	cd cxx && $(PINNED_GO) run honnef.co/go/tools/cmd/staticcheck@$(STATICCHECK_VERSION) ./...

vet:
	cd cxx && $(GO) vet ./...

# Build-only Windows foundation: compile and vet (tests included) for both
# Windows architectures. Windows is deliberately absent from PLATFORMS and is
# never staged, released or published.
WINDOWS_CHECK_ARCHES := amd64 arm64

windows-check:
	@set -e; for arch in $(WINDOWS_CHECK_ARCHES); do \
		echo "windows/$$arch: go build + go vet"; \
		(cd cxx && GOOS=windows GOARCH=$$arch CGO_ENABLED=0 $(GO) build ./... && GOOS=windows GOARCH=$$arch CGO_ENABLED=0 $(GO) vet ./...); \
	done

# darwin is a release platform but CI runs on Linux: compile and vet (tests
# included) the darwin-only files (launchd, atomic exchange, ...) for both Mac
# architectures.
DARWIN_CHECK_ARCHES := amd64 arm64

darwin-check:
	@set -e; for arch in $(DARWIN_CHECK_ARCHES); do \
		echo "darwin/$$arch: go build + go vet"; \
		(cd cxx && GOOS=darwin GOARCH=$$arch CGO_ENABLED=0 $(GO) build ./... && GOOS=darwin GOARCH=$$arch CGO_ENABLED=0 $(GO) vet ./...); \
	done

clean:
	rm -rf bin

# Cross-compile one artifact per platform into the canonical cxx store.
release:
	@set -e; \
	v=$$(echo "$(VERSION)" | sed 's/^v//'); \
	for plat in $(PLATFORMS); do \
		os=$${plat%/*}; arch=$${plat##*/}; \
		platform="$$os-$$arch"; \
		platform_dir="$(OUTROOT)/cxx/$$platform"; \
		outdir="$$platform_dir/v$$v"; \
		mkdir -p "$$outdir"; \
		outbin="$$(cd "$$outdir" && pwd)/cxx"; \
		echo ">> cxx $$os/$$arch -> $$outbin"; \
		(cd cxx && GOOS=$$os GOARCH=$$arch CGO_ENABLED=0 $(GO) build -trimpath -ldflags="$(LDFLAGS)" -o "$$outbin" ./cmd/cxx); \
		sha=$$(sha256sum "$$outbin" | awk '{print $$1}'); \
		size=$$(wc -c < "$$outbin" | tr -d ' '); \
		printf '%s  cxx\n' "$$sha" > "$$outdir/cxx.sha256"; \
		PYTHONDONTWRITEBYTECODE=1 $(PYTHON) scripts/merge-manifest.py \
			"$$platform_dir/manifest.json" cxx "$$os" "$$arch" "$$v" "$$sha" "$$size" "$(DATE)"; \
	done

# Publish a previously staged VERSION into the served wrapper store. Version
# directories are immutable; manifests are merged atomically so rollback
# entries survive later publications.
publish-release:
	PYTHONDONTWRITEBYTECODE=1 $(PYTHON) scripts/publish-release.py "$(OUTROOT)" "$(PUBLISH_ROOT)" "$$(echo "$(VERSION)" | sed 's/^v//')"

# Legacy developer helper for the tracked fallback key. Fresh installations use
# PUBLIC_KEY_FILE and must not invoke this target or modify tracked key material.
pubkey:
	@if [ ! -f ../storage/wrapper/v2/keys/signing.ed25519.pub ]; then \
		echo "missing storage/wrapper/v2/keys/signing.ed25519.pub" >&2; exit 1; \
	fi
	@cp ../storage/wrapper/v2/keys/signing.ed25519.pub cxx/internal/signing/pubkey.pem
