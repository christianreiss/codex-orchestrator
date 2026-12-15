package kimi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// Kimi 2.9.0's organization policy outranks user config, so the doctor names
// the scope and warns only when it can drop the fleet's hooks or MCP servers.
func TestManagedPolicyCheckReportsBlockingKimiPolicy(t *testing.T) {
	root := filepath.Join(t.TempDir(), "kimi", "code")
	if _, tone, value := managedPolicyCheck(root); tone != terminalui.ToneOK || !strings.HasPrefix(value, "none") {
		t.Fatalf("absent scope: %v %q", tone, value)
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "config.toml"), []byte("default_model = \"corp\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		policy string
		tone   terminalui.Tone
		want   []string
	}{
		{"", terminalui.ToneOK, []string{"config.toml", "outranks fleet config"}},
		{"[models]\nallowed_providers = [\"managed:kimi-code\"]\n[hooks]\ndisabled = [\"Notification\"]\n[mcp]\nallowed_servers = [\"ck*\", \"cxx-agent\"]\ndenied_servers = [\"other\"]\n", terminalui.ToneOK, []string{"policy.toml"}},
		{"[hooks]\nallow_managed_only = true\n", terminalui.ToneWarn, []string{"drops the fleet receiver hooks"}},
		{"[hooks]\ndisabled = [\"Stop\", \"Notification\", \"UserPromptSubmit\"]\n", terminalui.ToneWarn, []string{"turns off UserPromptSubmit, Stop"}},
		{"[mcp]\nallow_managed_only = true\n", terminalui.ToneWarn, []string{"drops ckx and cxx-agent"}},
		{"[mcp]\ndenied_servers = [\"cxx-*\"]\n", terminalui.ToneWarn, []string{"excludes cxx-agent"}},
		{"[mcp]\nallowed_servers = [\"corp\"]\n", terminalui.ToneWarn, []string{"excludes ckx", "excludes cxx-agent"}},
		{"[hooks\n", terminalui.ToneWarn, []string{"does not parse"}},
	} {
		path := filepath.Join(root, "policy.toml")
		_ = os.Remove(path)
		if tc.policy != "" {
			if err := os.WriteFile(path, []byte(tc.policy), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		label, tone, value := managedPolicyCheck(root)
		if label != "Org policy" || tone != tc.tone {
			t.Fatalf("%q: %s %v %q", tc.policy, label, tone, value)
		}
		for _, want := range tc.want {
			if !strings.Contains(value, want) {
				t.Fatalf("%q: %q lacks %q", tc.policy, value, want)
			}
		}
	}
	if entries, _ := os.ReadDir(root); len(entries) != 2 {
		t.Fatal("doctor changed the managed scope")
	}
}

func TestDoctorShowsManagedPolicyOnlyWhenPresent(t *testing.T) {
	previous := managedPolicyRoot
	defer func() { managedPolicyRoot = previous }()
	root := filepath.Join(t.TempDir(), "code")
	managedPolicyRoot = func() string { return root }
	in := startupFixture(t)
	has := func() (bool, []string) {
		report := doctorReport(doctorInput{Config: in.Config, Home: in.Home, Auth: in.Auth, AuthErr: in.AuthErr})
		for _, row := range report.Rows {
			if row.Label == "Org policy" {
				return true, []string{row.Hint}
			}
		}
		return false, report.Hints
	}
	if shown, _ := has(); shown {
		t.Fatal("absent scope shown")
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "policy.toml"), []byte("[mcp]\nallow_managed_only = true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	shown, hints := has()
	if !shown || !strings.Contains(strings.Join(hints, "\n"), "organization policy") {
		t.Fatalf("blocking policy not reported: %v %v", shown, hints)
	}
}

// T-1: a CLI behind the fleet target is information (TD-10): the row is
// muted, it carries no `ckx update` step, and the verdict counts only rows
// the card marks.
func TestDoctorCLIBehindFleetTargetIsInformation(t *testing.T) {
	in := startupFixture(t)
	in.Auth.Versions.ClientVersion = textPointer("2.6.0")
	report := doctorReport(doctorInput{Config: in.Config, Home: in.Home, Auth: in.Auth, CLIPath: "/usr/bin/kimi", EngineVersion: "2.5.2"})
	found := false
	worst := terminalui.ToneOK
	for _, row := range report.Rows {
		switch terminalui.DoctorTone(row) {
		case terminalui.ToneFail:
			worst = terminalui.ToneFail
		case terminalui.ToneWarn:
			if worst != terminalui.ToneFail {
				worst = terminalui.ToneWarn
			}
		}
		if row.Label != "CLI" {
			continue
		}
		found = true
		if !strings.Contains(row.Value, "fleet target 2.6.0") || terminalui.DoctorTone(row) != terminalui.ToneDim || row.Hint != "" {
			t.Fatalf("CLI row = %+v", row)
		}
	}
	if !found {
		t.Fatalf("no CLI row: %+v", report.Rows)
	}
	for _, hint := range report.Hints {
		if strings.Contains(hint, "ckx update") {
			t.Fatalf("doctor asks for a CLI update: %q", report.Hints)
		}
	}
	if report.Result.Tone != worst {
		t.Fatalf("verdict %q does not follow the marked rows (%q): %+v", report.Result.Tone, worst, report.Rows)
	}
}
