package kimi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// The app golden pins what ckx prints and decides for argv, what managed sync
// sends and writes, and what uninstall says and leaves. It was written once
// from the code before the Grok/Kimi flow moved into a shared package; a
// difference means a move changed behaviour.

var appGoldenArgv = [][]string{
	{},
	{"--config", "/etc/fleet.json"},
	{"--config"},
	{"-4", "--debug", "run", "fix", "it"},
	{"resume", "abc"},
	{"resume", "--quota-choice-reset"},
	{"--status", "--minimal"},
	{"sync", "--allow-concurrent-sync", "--minimal-output", "extra"},
	{"doctor", "--silent"},
	{"--uninstall", "--yes"},
	{"--execute"},
	{"--execute", "say", "hi"},
	{"-W"},
	{"--wrapper-help"},
	{"-U"},
	{"--cron", "run"},
	{"accounts", "use", "2"},
	{"login", "--device"},
	{"--quota-choice-reset", "prompt words"},
	{"--skip-boot", "--help"},
	{"mcp", "login", "server"},
	{"mcp", "add", "--env", "login", "x"},
	{"update", "--version", "1.2.3"},
	{"install"},
	{"setup"},
	{"login"},
	{"auth", "login"},
	{"help"},
	{"--version"},
	{"version"},
	{"-p", "hello"},
	{"--", "update"},
}

func appGoldenNormalise(out []byte, replacements map[string]string) []byte {
	keys := make([]string, 0, len(replacements))
	for k := range replacements {
		if k != "" {
			keys = append(keys, k)
		}
	}
	// Longest first, so a nested temp dir is not cut by its parent.
	sort.Slice(keys, func(i, j int) bool { return len(keys[i]) > len(keys[j]) })
	for _, k := range keys {
		out = bytes.ReplaceAll(out, []byte(k), []byte(replacements[k]))
	}
	return out
}

func checkAppGolden(t *testing.T, name string, got []byte) {
	t.Helper()
	path := filepath.Join("testdata", name)
	if os.Getenv("CXX_WRITE_APP_GOLDEN") == "1" {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}
	if !bytes.Equal(want, got) {
		t.Fatalf("output differs from %s:\n--- got ---\n%s", path, got)
	}
}

func formatAppGoldenOptions(o options, err error) string {
	return fmt.Sprintf("choice=%v reset=%v config=%q skipBoot=%v concurrent=%v debug=%v ipv4=%v minimal=%v native=%v command=%q args=%q err=%v",
		o.choice != nil, o.quotaChoiceReset, o.configPath, o.skipBoot, o.concurrent, o.debug, o.ipv4, o.minimal, o.nativeInvocation, o.command, o.args, err)
}

func TestAppGoldenCommandLine(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("KIMI_CODE_HOME", filepath.Join(home, "native"))
	empty := t.TempDir()
	t.Setenv("PATH", empty)
	var out bytes.Buffer
	for _, argv := range appGoldenArgv {
		fmt.Fprintf(&out, "argv %q\n", argv)
		fmt.Fprintf(&out, "  parse   %s\n", formatAppGoldenOptions(parse(append([]string{}, argv...))))
		fmt.Fprintf(&out, "  native  %s\n", formatAppGoldenOptions(nativeOptions(append([]string{}, argv...))))
		fmt.Fprintf(&out, "  refusal %q\n", managedNativeRefusal(append([]string{}, argv...)))
		fmt.Fprintf(&out, "  help    %v\n", isHelpPassthrough(append([]string{}, argv...)))
	}
	fmt.Fprintln(&out, "wrapper help:")
	PrintWrapperHelp(&out, terminalui.Caps{NoColor: true, Dumb: true, Columns: 200})
	var stdout, stderr bytes.Buffer
	code := cronCommand(context.Background(), &config.Config{Engine: config.EngineKimi}, nil, options{args: []string{"bogus"}}, &stdout, &stderr)
	fmt.Fprintf(&out, "cron bogus: code=%d stdout=%q stderr=%q\n", code, stdout.String(), stderr.String())
	checkAppGolden(t, "cli.golden", appGoldenNormalise(out.Bytes(), map[string]string{home: "<home>", empty: "<path>"}))
}

type appGoldenServer struct {
	srv *httptest.Server
	log bytes.Buffer
}

func newAppGoldenServer(t *testing.T, routes map[string]string) *appGoldenServer {
	s := &appGoldenServer{}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		fmt.Fprintf(&s.log, "> %s %s %s\n", r.Method, r.URL.RequestURI(), raw)
		body, ok := routes[r.Method+" "+r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, `{"code":"golden_unrouted"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func appGoldenTree(t *testing.T, out *bytes.Buffer, label, root string, show map[string]bool) {
	t.Helper()
	fmt.Fprintf(out, "%s:\n", label)
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || path == root {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		if d.IsDir() {
			fmt.Fprintf(out, "  %s/\n", rel)
			return nil
		}
		info, _ := d.Info()
		fmt.Fprintf(out, "  %s %v\n", rel, info.Mode().Perm())
		if show[rel] {
			body, _ := os.ReadFile(path)
			for _, line := range strings.Split(strings.TrimRight(string(body), "\n"), "\n") {
				fmt.Fprintf(out, "    | %s\n", line)
			}
		}
		return nil
	})
}

func TestAppGoldenManagedSync(t *testing.T) {
	for _, routing := range []bool{false, true} {
		t.Run(fmt.Sprintf("memory_routing_%v", routing), func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
			nativeHome := filepath.Join(home, "native")
			t.Setenv("KIMI_CODE_HOME", nativeHome)
			if err := native.AtomicWrite(filepath.Join(nativeHome, "config.toml"), []byte("[models]\nuser_setting='keep'\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := native.AtomicWrite(filepath.Join(nativeHome, "AGENTS.md"), []byte("# old fleet\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			data := map[string]any{
				"status":   "ok",
				"agents":   map[string]any{"status": "updated", "version_id": 3, "content": "# Fleet instructions\n"},
				"config":   map[string]any{"status": "updated", "version_id": 4, "content": "[models]\ndefault='m-1'\n", "owned_paths": []string{"models.default"}},
				"versions": map[string]any{"client_version": "1.0.99"},
			}
			if routing {
				data["memory_routing"] = map[string]any{"enabled": true, "content": "fleet reminder"}
			}
			bootstrap, _ := json.Marshal(map[string]any{"status": "ok", "data": data})
			server := newAppGoldenServer(t, map[string]string{
				"POST /sync/bootstrap": string(bootstrap),
				"GET /skills":          `{"status":"ok","data":{}}`,
				"POST /host/users":     `{"status":"ok","data":{"users":[]}}`,
			})
			client := &orchestrator.Client{BaseURL: server.srv.URL, HTTP: server.srv.Client()}
			cfg := &config.Config{Engine: config.EngineKimi}
			cfg.Host.EnginesList = []string{config.EngineKimi}
			var out bytes.Buffer
			for i := 0; i < 2; i++ {
				summary, err := syncMeasuredManaged(context.Background(), cfg, client)
				fmt.Fprintf(&out, "sync %d: err=%v summary=%+v\n", i+1, err, summary)
			}
			out.Write(appGoldenStripHostUser(server.log.Bytes()))
			appGoldenTree(t, &out, "native home", nativeHome, map[string]bool{"AGENTS.md": true, "config.toml": true})
			checkAppGolden(t, fmt.Sprintf("sync_routing_%v.golden", routing), appGoldenNormalise(out.Bytes(), map[string]string{home: "<home>", server.srv.URL: "<server>"}))
		})
	}
}

func TestAppGoldenUninstall(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	nativeHome := filepath.Join(home, "native")
	t.Setenv("KIMI_CODE_HOME", nativeHome)
	if err := native.AtomicWrite(filepath.Join(nativeHome, "AGENTS.md"), []byte("# fleet\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := native.SyncConfig(nativeHome, []byte("[mcp_servers.fleet]\nurl = \"https://fixture\"\n"), []string{"mcp_servers.fleet"}); err != nil {
		t.Fatal(err)
	}
	state, err := native.StateDir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, "managed-agents.sha256"), []byte(sha("# fleet\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	// The delete answer is not authoritative, so shared cxx artifacts stay.
	server := newAppGoldenServer(t, map[string]string{
		"POST /host/users": `{"status":"ok","data":{"users":[]}}`,
	})
	client := &orchestrator.Client{BaseURL: server.srv.URL, HTTP: server.srv.Client()}
	var stdout, stderr, out bytes.Buffer
	err = uninstall(context.Background(), &config.Config{Engine: config.EngineKimi}, client, &stdout, &stderr)
	fmt.Fprintf(&out, "err=%v\nstdout:\n%sstderr:\n%s", err, stdout.String(), stderr.String())
	out.Write(appGoldenStripHostUser(server.log.Bytes()))
	appGoldenTree(t, &out, "home after uninstall", home, map[string]bool{})
	checkAppGolden(t, "uninstall.golden", appGoldenNormalise(out.Bytes(), map[string]string{home: "<home>", server.srv.URL: "<server>"}))
}

// appGoldenStripHostUser drops the machine's user and host name from the
// /host/users request the golden records.
func appGoldenStripHostUser(raw []byte) []byte {
	var out bytes.Buffer
	for _, line := range strings.SplitAfter(string(raw), "\n") {
		if strings.HasPrefix(line, "> POST /host/users ") {
			line = "> POST /host/users <user and host>\n"
		}
		out.WriteString(line)
	}
	return out.Bytes()
}
