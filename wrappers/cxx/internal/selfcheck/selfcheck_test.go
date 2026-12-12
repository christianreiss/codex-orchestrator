package selfcheck

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func clearConfigPaths(t *testing.T) {
	t.Helper()
	testhome.Isolate(t)
	for _, name := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
		t.Setenv(name, "")
	}
}

func TestCommandReportsVersionOnAHostWithoutConfigs(t *testing.T) {
	clearConfigPaths(t)
	var out, errs bytes.Buffer
	if code := RunCommand([]string{"--json"}, "1.2.3", &out, &errs); code != 0 || errs.Len() != 0 {
		t.Fatalf("code=%d stderr=%s", code, &errs)
	}
	var report Report
	if err := json.Unmarshal(out.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	if !report.OK || report.Version != "1.2.3" || report.ConfigSchema != config.SchemaVersion || len(report.Engines) != 0 {
		t.Fatalf("report=%+v", report)
	}
}

func TestCommandFailsOnAConfigItCannotVerify(t *testing.T) {
	clearConfigPaths(t)
	path := filepath.Join(os.Getenv("HOME"), ".config", "codex-orchestrator", "ckx.json")
	configtest.NewKey(t).Write(t, path, configtest.Config(config.EngineKimi, "https://fixture.test"))
	var out, errs bytes.Buffer
	if code := RunCommand(nil, "1.2.3", &out, &errs); code != 1 || !strings.Contains(out.String(), "self-check: failed") || !strings.Contains(out.String(), "kimi: ") {
		t.Fatalf("code=%d out=%s", code, &out)
	}
}

func TestCoversNeedsEveryWorkingConfig(t *testing.T) {
	ok := func(name string) Engine { return Engine{Engine: name, OK: true} }
	bad := func(name string) Engine { return Engine{Engine: name, Error: "signature invalid"} }
	for _, tc := range []struct {
		name               string
		current, candidate []Engine
		noKey              bool
		want               string
	}{
		{name: "same", current: []Engine{ok("codex"), ok("claude")}, candidate: []Engine{ok("codex"), ok("claude")}},
		{name: "one lost", current: []Engine{ok("codex"), ok("claude")}, candidate: []Engine{ok("codex"), bad("claude")}, want: "Claude: signature invalid"},
		{name: "not reported", current: []Engine{ok("codex")}, want: "Codex: not found"},
		{name: "already broken", current: []Engine{ok("codex"), bad("claude")}, candidate: []Engine{ok("codex"), bad("claude")}},
		{name: "repaired", current: []Engine{ok("codex"), bad("claude")}, candidate: []Engine{ok("codex"), ok("claude")}},
		{name: "nothing to check", current: []Engine{bad("codex")}, candidate: []Engine{ok("codex")}, want: "no usable signed configuration"},
		{name: "no key", current: []Engine{ok("codex")}, candidate: []Engine{ok("codex")}, noKey: true, want: "signing key"},
	} {
		err := Covers(Report{Engines: tc.current}, Report{SigningKey: !tc.noKey, Engines: tc.candidate})
		if (err == nil) != (tc.want == "") || err != nil && !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
}
