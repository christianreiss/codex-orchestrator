package update

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestOnlyAVerifiedConfigurationNamesARelease(t *testing.T) {
	testhome.Isolate(t)
	cfg := configtest.Config(config.EngineCodex, "https://fixture.test")
	if _, err := Install(context.Background(), &cfg, slog.New(slog.DiscardHandler)); err == nil || !strings.Contains(err.Error(), "signed configuration") {
		t.Fatalf("install: %v", err)
	}
	if _, err := Prefetch(context.Background(), &cfg); err == nil || !strings.Contains(err.Error(), "signed configuration") {
		t.Fatalf("prefetch: %v", err)
	}
	cfg.Wrapper.BinaryURL = "/wrapper/v2/cxx"
	address, digest, version, err := signedTarget(configtest.NewKey(t).Signed(t, cfg))
	if err != nil || address != "https://fixture.test/wrapper/v2/cxx" || digest != cfg.Wrapper.BinarySHA256 || version != cfg.Wrapper.Version {
		t.Fatalf("target %q %q %q %v", address, digest, version, err)
	}
}

func TestCandidateMustProveItself(t *testing.T) {
	testhome.Isolate(t)
	cfg := configtest.NewKey(t).Signed(t, configtest.Config(config.EngineCodex, "https://fixture.test"))
	for _, tc := range []struct{ name, script, want string }{
		{"no self-check", "echo 'unknown command' >&2; exit 2", "unknown command"},
		{"version only", "echo 'cxx 1.0.0 (commit abc)'", "self-check did not finish"},
		{"another release", `echo '{"ok":true,"version":"0.9.0","signing_key":true}'`, `version "0.9.0"`},
		{"no signing key", `echo '{"version":"1.0.0"}'; exit 1`, "signing key"},
	} {
		path := filepath.Join(t.TempDir(), ".cxx-wrapper-1.new")
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+tc.script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		_, cleanup, err := verifyStagedExecutable(context.Background(), path, nil, cfg)
		cleanup()
		if err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "the current version stays") {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
}
