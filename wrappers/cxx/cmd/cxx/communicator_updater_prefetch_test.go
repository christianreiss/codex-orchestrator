package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

// The updater's own prefetch downloads the release the signed config names,
// checks its digest and lets it prove itself before anything is staged. This
// isolated home holds no signed config the test binary can verify (it embeds
// no signing key), so selfcheck.Covers refuses every candidate here: the
// refusal shows the self-check ran, and nothing may be staged.
func TestUpdaterDefaultPrefetchChecksBeforeStaging(t *testing.T) {
	testhome.Isolate(t)
	body := []byte("#!/bin/sh\nif [ \"$1\" = self-check ]; then echo '{\"ok\":true,\"version\":\"0.9.82\",\"signing_key\":true,\"engines\":[]}'; exit 0; fi\nexit 3\n")
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	downloads := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { downloads++; _, _ = w.Write(body) }))
	defer srv.Close()
	key := configtest.NewKey(t)
	signed := func(sha string) *config.Config {
		cfg := configtest.Config(config.EngineCodex, srv.URL)
		cfg.Wrapper = config.Wrapper{Version: "0.9.82", BinaryURL: srv.URL + "/cxx", BinarySHA256: sha}
		return key.Signed(t, cfg)
	}
	u := newCommUpdater(&fakeUpdaterEnv{})
	if err := u.prefetch(context.Background(), signed(strings.Repeat("cd", 32))); err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("another digest: %v", err)
	}
	err := u.prefetch(context.Background(), signed(digest))
	if !errors.As(err, new(*coreupdate.RefusedError)) || prefetchReason(err) != "self_check_failed" {
		t.Fatalf("candidate was not self-checked: %v", err)
	}
	if downloads != 2 {
		t.Fatalf("downloads %d", downloads)
	}
	staged, err := coreupdate.StagedPath(digest)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(staged); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("staged an unchecked release: %v", err)
	}
}
