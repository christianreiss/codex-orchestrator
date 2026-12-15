package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// assertGolden compares got with testdata/name. A missing file is written
// once from the code under test; an existing one is never rewritten.
func assertGolden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Fatalf("created %s; run again", path)
	}
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != got {
		t.Fatalf("%s changed:\n--- want\n%s\n--- got\n%s", path, want, got)
	}
}

// What Install and Prefetch send to the server and how they report its
// answers. Install never reaches its swap here: the body never matches.
func TestDownloadWireGolden(t *testing.T) {
	testhome.Isolate(t)
	body := []byte("#!/bin/sh\nexit 0\n")
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	var (
		mu  sync.Mutex
		log strings.Builder
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		var headers []string
		for name, values := range r.Header {
			// The length of a failure report holds the server's random port.
			if name == "Accept-Encoding" || name == "Content-Length" {
				continue
			}
			headers = append(headers, name+": "+strings.Join(values, ","))
		}
		sort.Strings(headers)
		fmt.Fprintf(&log, "%s %s\n  %s\n", r.Method, r.URL.Path, strings.Join(headers, "\n  "))
		switch r.URL.Path {
		case "/missing":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":"error","code":"not_found","message":"no such release"}`))
		default:
			_, _ = w.Write(body)
		}
	}))
	defer srv.Close()
	key := configtest.NewKey(t)
	signed := func(path, sha string) *config.Config {
		cfg := configtest.Config(config.EngineCodex, srv.URL)
		cfg.Wrapper.BinaryURL, cfg.Wrapper.BinarySHA256, cfg.Wrapper.Version = path, sha, "1.2.3"
		return key.Signed(t, cfg)
	}
	old := checkCandidate
	checkCandidate = func(_ context.Context, path string, cfg *config.Config) error {
		mu.Lock()
		defer mu.Unlock()
		fmt.Fprintf(&log, "self-check %s for %s\n", filepath.Base(filepath.Dir(path)), cfg.Wrapper.Version)
		return nil
	}
	t.Cleanup(func() { checkCandidate = old })
	home := os.Getenv("HOME")
	record := func(step string, result string, err error) {
		mu.Lock()
		defer mu.Unlock()
		result = strings.ReplaceAll(result, home, "$HOME")
		text := "<nil>"
		if err != nil {
			text = strings.ReplaceAll(strings.ReplaceAll(err.Error(), srv.URL, "$SERVER"), home, "$HOME")
		}
		fmt.Fprintf(&log, "%s => %q, %s\n", step, result, text)
	}
	ctx := context.Background()
	logger := slog.New(slog.DiscardHandler)

	result, err := Install(ctx, signed("/missing", digest), logger)
	record("install missing", result, err)
	result, err = Install(ctx, signed("/release", strings.Repeat("b", 64)), logger)
	record("install wrong digest", result, err)
	result, err = Prefetch(ctx, signed("/missing", digest))
	record("prefetch missing", result, err)
	result, err = Prefetch(ctx, signed("/release", strings.Repeat("b", 64)))
	record("prefetch wrong digest", result, err)
	result, err = Prefetch(ctx, signed("/release", digest))
	record("prefetch", result, err)
	result, err = Prefetch(ctx, signed("/release", digest))
	record("prefetch again", result, err)
	assertGolden(t, "download_wire.golden", log.String())
}

// The self-check of a candidate judges the caller's config file through the
// engine's config path variable.
func TestSelfCheckConfigVariableGolden(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "candidate")
	if err := os.WriteFile(script, []byte(`#!/bin/sh
printf '{"ok":true,"version":"cdx=%s clx=%s cgx=%s ckx=%s","signing_key":true}' "$CDX_CONFIG_PATH" "$CLX_CONFIG_PATH" "$CGX_CONFIG_PATH" "$CKX_CONFIG_PATH"
`), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
		t.Setenv(key, "")
	}
	var b strings.Builder
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		report, err := runSelfCheck(context.Background(), script, map[string]string{engine: "/configs/" + engine + ".json"})
		fmt.Fprintf(&b, "%s: %s %v\n", engine, report.Version, err)
	}
	report, err := runSelfCheck(context.Background(), script, nil)
	fmt.Fprintf(&b, "none: %s %v\n", report.Version, err)
	assertGolden(t, "selfcheck_env.golden", b.String())
}
