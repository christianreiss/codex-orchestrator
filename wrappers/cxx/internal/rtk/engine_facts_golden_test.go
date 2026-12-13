package rtk

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// assertEngineFactsGolden compares got with testdata/name. A missing file is
// written once from the code under test; an existing one is never rewritten.
func assertEngineFactsGolden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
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

// `cxx rtk status` for every engine selection on a host without configs.
func TestStatusGolden(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
		t.Setenv(key, "")
	}
	var b strings.Builder
	for _, args := range [][]string{
		{"status"}, {"status", "--json"},
		{"status", "--engine", "codex"}, {"status", "--engine", "claude", "--json"},
		{"status", "--engine", "grok"}, {"status", "--engine", "kimi", "--json"},
		{"status", "--engine", "other"}, {"status", "--engine"}, {"bogus"},
	} {
		var out, errOut bytes.Buffer
		code := Command(args, "", strings.NewReader(""), &out, &errOut)
		fmt.Fprintf(&b, "$ cxx rtk %s\nexit %d\n%s%s", strings.Join(args, " "), code, out.String(), errOut.String())
	}
	var out, errOut bytes.Buffer
	code := Command([]string{"status"}, "grok", strings.NewReader(""), &out, &errOut)
	fmt.Fprintf(&b, "$ cgx rtk status\nexit %d\n%s%s", code, out.String(), errOut.String())
	assertEngineFactsGolden(t, "status.golden", b.String())
}

// The readiness report body a launch sends for a disabled policy and for a
// policy this build cannot apply, per engine.
func TestReportBodyGolden(t *testing.T) {
	bodies := make(chan string, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		bodies <- r.Method + " " + r.URL.Path + " " + string(raw)
		w.Write([]byte(`{"reported":true}`))
	}))
	defer srv.Close()
	revision := "rev-7"
	var b strings.Builder
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		for _, enabled := range []bool{false, true} {
			t.Setenv("HOME", t.TempDir())
			cfg := &config.Config{Engine: engine, Orchestrator: config.Orchestrator{BaseURL: srv.URL + "/", APIKey: "fixture-key"},
				RTK: &config.RTKPolicy{Enabled: enabled, Protocol: 1, Version: "0.0.0", PolicyRevision: &revision, AdapterMode: "instructions"}}
			s, err := Prepare(context.Background(), cfg, []string{"--flag"}, nil, t.TempDir(), io.Discard, engine+"-cli 1.2.3 (build)")
			s.Close()
			fmt.Fprintf(&b, "== %s enabled=%t err=%v\n", engine, enabled, err)
			select {
			case body := <-bodies:
				b.WriteString(body + "\n")
			case <-time.After(5 * time.Second):
				t.Fatal("no report")
			}
			// The report records its acknowledgement under HOME after the
			// server answered; wait for it before HOME's temp dir goes away.
			pendingReports.Wait()
		}
	}
	assertEngineFactsGolden(t, "report.golden", b.String())
}
