package enginedestroy

import (
	"context"
	"errors"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func exists(path string) bool { _, err := os.Lstat(path); return err == nil }

func testOpts(home string, calls *[]string) Options {
	return Options{
		Home:   home,
		Getenv: func(k string) string { return map[string]string{"TMPDIR": filepath.Join(home, "tmp")}[k] },
		ConfigPath: func(e string) (string, error) {
			return filepath.Join(home, ".config", "codex-orchestrator", map[string]string{"grok": "cgx.json", "claude": "clx.json", "codex": "cdx.json", "kimi": "ckx.json"}[e]), nil
		},
		RemoveAlias:  func(_ context.Context, e string) error { *calls = append(*calls, "alias:"+e); return nil },
		RemoveShim:   func(e string) error { *calls = append(*calls, "shim:"+e); return nil },
		NPMUninstall: func(_ context.Context, p string) error { *calls = append(*calls, "npm:"+p); return nil },
		RemoveClaudeKeychain: func(context.Context) error {
			*calls = append(*calls, "keychain:claude")
			return nil
		},
		RemoveClaudeChannelPolicy: func() error { *calls = append(*calls, "policy:claude"); return nil },
	}
}

func TestDestroyGrokRemovesEverythingAndNothingElse(t *testing.T) {
	home := t.TempDir()
	cfg := filepath.Join(home, ".config", "codex-orchestrator")
	write(t, filepath.Join(cfg, "cgx.json"), "{}")
	write(t, filepath.Join(cfg, "cgx.json.sig"), "sig")
	write(t, filepath.Join(cfg, "clx.json"), "{}")
	write(t, filepath.Join(home, ".grok", "auth.json"), "secret")
	write(t, filepath.Join(home, ".cgx", "state", "grok-bin"), "x")
	write(t, filepath.Join(home, ".cxx", "engines", "grok", "1.0", "grok"), "bin")
	write(t, filepath.Join(home, ".cxx", "engines", "claude", "keep"), "bin")
	write(t, filepath.Join(home, "tmp", "cgx-runtime-abc", "f"), "x")
	if err := os.Chmod(filepath.Join(home, "tmp", "cgx-runtime-abc"), 0700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(home, "tmp", "cgx-runtime-abc", ".cxx-private-lease"), "")
	write(t, filepath.Join(home, ".claude", "settings.json"), "{}")
	write(t, filepath.Join(home, ".bashrc"), "export A=1\n\n# Added by cgx\nalias grok='cgx'\nexport B=2\n")

	var calls []string
	res, err := Run(context.Background(), "grok", testOpts(home, &calls))
	if err != nil || !res.Complete() {
		t.Fatalf("err=%v residue=%v", err, res.Residue)
	}
	for _, gone := range []string{
		filepath.Join(cfg, "cgx.json"), filepath.Join(cfg, "cgx.json.sig"),
		filepath.Join(home, ".grok"), filepath.Join(home, ".cgx"),
		filepath.Join(home, ".cxx", "engines", "grok"), filepath.Join(home, "tmp", "cgx-runtime-abc"),
	} {
		if exists(gone) {
			t.Errorf("%s survived", gone)
		}
	}
	for _, kept := range []string{filepath.Join(cfg, "clx.json"), filepath.Join(home, ".claude", "settings.json"), filepath.Join(home, ".cxx", "engines", "claude", "keep")} {
		if !exists(kept) {
			t.Errorf("%s was removed", kept)
		}
	}
	rc, _ := os.ReadFile(filepath.Join(home, ".bashrc"))
	if string(rc) != "export A=1\n\nexport B=2\n" {
		t.Errorf("rc = %q", rc)
	}
	if strings.Join(calls, ",") != "shim:grok,alias:grok" {
		t.Errorf("calls = %v", calls)
	}

	// Second run is a clean no-op.
	res, err = Run(context.Background(), "grok", testOpts(home, &calls))
	if err != nil || !res.Complete() || len(res.Removed) != 0 {
		t.Fatalf("second run: err=%v removed=%v residue=%v", err, res.Removed, res.Residue)
	}
}

func TestDestroyClaudeKeepsUserMCPServers(t *testing.T) {
	home := t.TempDir()
	write(t, filepath.Join(home, ".claude.json"), `{"theme":"dark","mcpServers":{"fleet":{"a":1},"mine":{"b":2}}}`)
	write(t, filepath.Join(home, ".clx", "state", "managed-mcp.json"), `{"version":1,"names":["fleet"]}`)
	write(t, filepath.Join(home, ".claude", "projects", "p"), "x")
	write(t, filepath.Join(home, ".cxx", "claude-keychain", "security"), "#!/bin/sh\n")
	var calls []string
	res, err := Run(context.Background(), "claude", testOpts(home, &calls))
	if err != nil || !res.Complete() {
		t.Fatalf("err=%v residue=%v", err, res.Residue)
	}
	b, _ := os.ReadFile(filepath.Join(home, ".claude.json"))
	if !strings.Contains(string(b), `"mine"`) || strings.Contains(string(b), `"fleet"`) || !strings.Contains(string(b), `"theme"`) {
		t.Errorf(".claude.json = %s", b)
	}
	if exists(filepath.Join(home, ".claude")) || exists(filepath.Join(home, ".clx")) || exists(filepath.Join(home, ".cxx", "claude-keychain")) {
		t.Error("claude homes survived")
	}
	if got := strings.Join(calls, ","); got != "shim:claude,alias:claude,keychain:claude,policy:claude,npm:@anthropic-ai/claude-code" {
		t.Errorf("calls = %s", got)
	}
}

func TestDestroyClaudeReportsKeychainResidue(t *testing.T) {
	home := t.TempDir()
	var calls []string
	opts := testOpts(home, &calls)
	opts.RemoveClaudeKeychain = func(context.Context) error {
		return errors.New(`"Claude Code-credentials": security exit 36`)
	}
	opts.RemoveClaudeChannelPolicy = func() error { return errors.New("sudo: a password is required") }
	res, err := Run(context.Background(), "claude", opts)
	if residue := strings.Join(res.Residue, "\n"); err != nil || !strings.Contains(residue, "macOS keychain") || !strings.Contains(residue, "Claude channel policy") {
		t.Fatalf("err=%v residue=%v", err, res.Residue)
	}
	for _, engine := range []string{"codex", "grok", "kimi"} {
		calls = nil
		if _, err := Run(context.Background(), engine, testOpts(t.TempDir(), &calls)); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(strings.Join(calls, ","), ":claude") {
			t.Fatalf("%s destroy touched Claude's own items: %v", engine, calls)
		}
	}
}

func TestCodexHomeOverrideHonouredAndRootRefused(t *testing.T) {
	home := t.TempDir()
	custom := filepath.Join(t.TempDir(), "ch")
	write(t, filepath.Join(custom, "auth.json"), "x")
	var calls []string
	opt := testOpts(home, &calls)
	opt.Getenv = func(k string) string { return map[string]string{"CODEX_HOME": custom}[k] }
	if res, err := Run(context.Background(), "codex", opt); err != nil || !res.Complete() || exists(custom) {
		t.Fatalf("err=%v residue=%v exists=%v", err, res.Residue, exists(custom))
	}
	opt.Getenv = func(k string) string { return map[string]string{"CODEX_HOME": "/"}[k] }
	res, _ := Run(context.Background(), "codex", opt)
	if res.Complete() {
		t.Error("CODEX_HOME=/ must be refused and reported")
	}
	if _, err := Run(context.Background(), "codex", Options{Home: "relative"}); err == nil {
		t.Error("relative home must be rejected")
	}
}

func TestMarker(t *testing.T) {
	home := t.TempDir()
	if Done(home, "grok", "r1") {
		t.Fatal("done before marking")
	}
	if err := MarkDone(home, "grok", "r1"); err != nil {
		t.Fatal(err)
	}
	if !Done(home, "grok", "r1") || Done(home, "grok", "r2") || Done(home, "claude", "r1") {
		t.Fatal("marker must match engine and request id exactly")
	}
	// A marker from the unversioned routine makes the host run the current one once more.
	if err := os.WriteFile(markerPath(home, "grok"), []byte(`{"request_id":"r1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if Done(home, "grok", "r1") {
		t.Fatal("an older routine's marker must not count as done")
	}
}

func TestDestroyRemovesDanglingLauncherLinksOnly(t *testing.T) {
	home := t.TempDir()
	other := t.TempDir()
	mustWrite := func(path string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mustLink := func(target, link string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite(filepath.Join(home, ".grok", "bin", "grok"))
	mustWrite(filepath.Join(other, "tool"))
	mustLink(filepath.Join(home, ".grok", "bin", "grok"), filepath.Join(home, ".local", "bin", "grok"))
	mustLink("../.grok/bin/grok", filepath.Join(home, "bin", "grok"))
	mustLink(filepath.Join(other, "tool"), filepath.Join(home, ".local", "bin", "tool"))
	mustLink(filepath.Join(home, "gone", "elsewhere"), filepath.Join(home, ".local", "bin", "unrelated"))
	opt := Options{
		Home:   home,
		Getenv: func(k string) string { return map[string]string{"TMPDIR": filepath.Join(home, "tmp")}[k] },
		ConfigPath: func(string) (string, error) {
			return filepath.Join(home, ".config", "codex-orchestrator", "cgx.json"), nil
		},
		NPMUninstall: func(context.Context, string) error { return nil },
	}
	res, err := Run(context.Background(), "grok", opt)
	if err != nil || !res.Complete() {
		t.Fatalf("err=%v residue=%v", err, res.Residue)
	}
	for _, gone := range []string{filepath.Join(home, ".local", "bin", "grok"), filepath.Join(home, "bin", "grok")} {
		if _, err := os.Lstat(gone); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s should be removed: %v", gone, err)
		}
	}
	// A link that resolves, or dangles into a tree the routine does not own, stays.
	for _, kept := range []string{filepath.Join(home, ".local", "bin", "tool"), filepath.Join(home, ".local", "bin", "unrelated")} {
		if _, err := os.Lstat(kept); err != nil {
			t.Errorf("%s must stay: %v", kept, err)
		}
	}
	// A host that already destroyed the engine under the old routine still loses the link.
	mustLink(filepath.Join(home, ".grok", "bin", "grok"), filepath.Join(home, ".local", "bin", "grok"))
	if res, err := Run(context.Background(), "grok", opt); err != nil || !res.Complete() {
		t.Fatalf("rerun err=%v residue=%v", err, res.Residue)
	}
	if _, err := os.Lstat(filepath.Join(home, ".local", "bin", "grok")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("rerun left the dangling link: %v", err)
	}
}

func TestDestroyRefusesAnAncestorOfHome(t *testing.T) {
	parent := t.TempDir()
	home := filepath.Join(parent, "user")
	keep := filepath.Join(home, "documents", "keep")
	write(t, keep, "user data")
	var calls []string
	opt := testOpts(home, &calls)
	opt.Getenv = func(k string) string {
		if k == "CODEX_HOME" {
			return parent
		}
		return ""
	}
	res, err := Run(context.Background(), "codex", opt)
	if err != nil {
		t.Fatal(err)
	}
	if res.Complete() || !exists(keep) {
		t.Fatalf("ancestor deletion: residue=%v, user data exists=%v", res.Residue, exists(keep))
	}
}

func TestDestroyRefusesAnAncestorThroughParentSymlink(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "scope", "user")
	keep := filepath.Join(home, "documents", "keep")
	write(t, keep, "user data")
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	var calls []string
	opt := testOpts(home, &calls)
	opt.Getenv = func(k string) string {
		if k == "GROK_HOME" {
			return filepath.Join(alias, "scope")
		}
		return ""
	}
	res, err := Run(context.Background(), "grok", opt)
	if err != nil || res.Complete() || !exists(keep) {
		t.Fatalf("err=%v residue=%v user data exists=%v", err, res.Residue, exists(keep))
	}
}

func TestDestroyPreservesUnownedAndBusyTempDirectories(t *testing.T) {
	home := t.TempDir()
	unowned := filepath.Join(home, "tmp", "cgx-runtime-unowned")
	busy := filepath.Join(home, "tmp", "cgx-login-busy")
	write(t, filepath.Join(unowned, "keep"), "unowned")
	write(t, filepath.Join(busy, "keep"), "active")
	if err := os.Chmod(busy, 0700); err != nil {
		t.Fatal(err)
	}
	lease, err := ipc.TryAcquireSharedPath(filepath.Join(busy, ".cxx-private-lease"))
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	var calls []string
	res, err := Run(context.Background(), "grok", testOpts(home, &calls))
	if err != nil || res.Complete() || !exists(unowned) || !exists(busy) {
		t.Fatalf("err=%v residue=%v unowned=%v busy=%v", err, res.Residue, exists(unowned), exists(busy))
	}
}

// Every engine's wrapper appends `alias <native>='<wrapper>'` under an
// "# Added by <wrapper>" comment; destroying the engine removes exactly its own
// two lines from both rc files and leaves the other engines' lines alone.
func TestRunStripsTheEnginesOwnShellAlias(t *testing.T) {
	rc := "export A=1\n\n# Added by cdx\nalias codex='cdx'\n\n# Added by clx\nalias claude='clx'\n\n# Added by cgx\nalias grok='cgx'\n\n# Added by ckx\nalias kimi='ckx'\nexport B=2\n"
	for engine, want := range map[string][2]string{
		"codex":  {"alias codex='cdx'", "# Added by cdx"},
		"claude": {"alias claude='clx'", "# Added by clx"},
		"grok":   {"alias grok='cgx'", "# Added by cgx"},
		"kimi":   {"alias kimi='ckx'", "# Added by ckx"},
	} {
		t.Run(engine, func(t *testing.T) {
			home := t.TempDir()
			for _, name := range []string{".bashrc", ".zshrc"} {
				write(t, filepath.Join(home, name), rc)
			}
			var calls []string
			if _, err := Run(context.Background(), engine, testOpts(home, &calls)); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{".bashrc", ".zshrc"} {
				b, err := os.ReadFile(filepath.Join(home, name))
				if err != nil {
					t.Fatal(err)
				}
				got := string(b)
				for _, line := range want {
					if strings.Contains(got, line+"\n") {
						t.Errorf("%s still has %q", name, line)
					}
				}
				for other, lines := range map[string]string{"codex": "alias codex='cdx'", "claude": "alias claude='clx'", "grok": "alias grok='cgx'", "kimi": "alias kimi='ckx'"} {
					if other != engine && !strings.Contains(got, lines) {
						t.Errorf("%s lost %s's alias", name, other)
					}
				}
				if !strings.Contains(got, "export A=1") || !strings.Contains(got, "export B=2") {
					t.Errorf("%s lost unrelated lines: %q", name, got)
				}
			}
		})
	}
}
