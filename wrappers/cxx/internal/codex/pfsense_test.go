package codex

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"os"
	"path/filepath"
	"testing"
)

func TestPfSenseRejectsPreviousLauncherAtSameClientVersion(t *testing.T) {
	dir := t.TempDir()
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}

	if err := os.Mkdir(filepath.Join(dir, "lib"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, port := range pilotPorts {
		for _, file := range port.Files {
			write(filepath.Join(dir, file.Dest), "fixture")
		}
	}
	launcher := filepath.Join(dir, "codex")
	write(launcher, "#!/bin/sh\nexec /libexec/ld-elf.so.1 codex.bin \"$@\"\n")
	if pfSensePortFilesHealthy(launcher) {
		t.Fatal("accepted old loader-based launcher")
	}
	write(launcher, pfSenseCodexLauncher)
	if !pfSensePortFilesHealthy(launcher) {
		t.Fatal("rejected current launcher with complete private port")
	}
	if err := os.Remove(filepath.Join(dir, "codex-code-mode-host.bin")); err != nil {
		t.Fatal(err)
	}
	if pfSensePortFilesHealthy(launcher) {
		t.Fatal("accepted a missing Code Mode host binary")
	}
}

func TestPfSenseRejectsCorruptBakeryPackageBeforeExtraction(t *testing.T) {
	cfg := &config.Config{}
	cfg.Orchestrator.APIKey = "fixture-host-key"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/control/wrapper/v2/ports/pfsense/"+pilotPorts[0].SHA256+".pkg" || r.Header.Get("X-API-Key") != cfg.Orchestrator.APIKey {
			t.Errorf("unexpected package request at %q", r.URL.Path)
		}
		_, _ = w.Write([]byte("corrupt archive"))
	}))
	defer server.Close()
	cfg.Orchestrator.BaseURL = server.URL + "/control"
	dir := t.TempDir()
	err := installPfSensePort(context.Background(), cfg, dir)
	if err == nil || !strings.Contains(err.Error(), "SHA-256 mismatch") {
		t.Fatalf("expected checksum error, got %v", err)
	}
	for _, name := range []string{"port.pkg", "codex.bin", "codex"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("unexpected file %s after rejection: %v", name, err)
		}
	}
}
