package selfupdate_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
)

// assertGolden compares got with testdata/name. A missing file is written
// once from the code under test; an existing one is never rewritten.
func assertGolden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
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

// markers are the loop guards and hand-offs a continuation can inherit.
var markers = []string{
	"CODEX_WRAPPER_RESTARTED", "CODEX_WRAPPER_RESTART_DEPTH", "CLAUDE_WRAPPER_RESTARTED", "CLAUDE_WRAPPER_RESTART_DEPTH",
	"CGX_WRAPPER_RESTARTED", "CKX_WRAPPER_RESTARTED", "CXX_UPDATE_WRAPPER_DONE", "CXX_LAUNCH_UPDATED",
}

// recordingCandidate is a release that answers the self-check and records,
// with shell builtins only, how the route continued in it.
func recordingCandidate(version string, ok bool, record string) []byte {
	engines := make([]string, 0, len(aliases))
	for _, engine := range []string{"claude", "codex", "grok", "kimi"} {
		engines = append(engines, fmt.Sprintf(`{"engine":"%s","ok":%t,"error":"unknown config field"}`, engine, ok))
	}
	report := fmt.Sprintf(`{"ok":%t,"version":"%s","signing_key":true,"engines":[%s]}`, ok, version, strings.Join(engines, ","))
	var script strings.Builder
	fmt.Fprintf(&script, "#!/bin/sh\nif [ \"$1\" = self-check ]; then echo '%s'; exit 0; fi\n{\necho \"argv $*\"\n", report)
	for _, name := range markers {
		fmt.Fprintf(&script, "echo \"%s=${%s-<unset>}\"\n", name, name)
	}
	fmt.Fprintf(&script, "} >> '%s'\n", record)
	return []byte(script.String())
}

// What every remaining update route does, run as a real process from this
// build: exit status, output, the requests it makes, whether it replaced the
// binary and how it continued in the new one.
func TestUpdateRoutesGolden(t *testing.T) {
	// Output and requests name the platform; recorded on linux/amd64 (CI).
	if runtime.GOOS+"/"+runtime.GOARCH != "linux/amd64" {
		t.Skip("route goldens are recorded on linux/amd64")
	}
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	key := configtest.NewKey(t)
	built := filepath.Join(t.TempDir(), "cxx")
	build := exec.Command("go", "build", "-o", built, "-ldflags", "-X main.Version="+runningVersion+" "+key.LinkerFlag(t), "./cmd/cxx")
	build.Dir = "../.."
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, out)
	}
	original, err := os.ReadFile(built)
	if err != nil {
		t.Fatal(err)
	}

	type scenario struct {
		name string
		// signed is the release the signed configuration names; offered is
		// what the unsigned server answer names.
		signed, offered string
		otherDigest     bool
		failSelfCheck   bool
		pendingLogin    bool // an unsent native login the server refuses to store
		env             []string
	}
	scenarios := []scenario{
		{name: "signed release", signed: signedVersion, offered: signedVersion},
		{name: "other digest", signed: signedVersion, offered: signedVersion, otherDigest: true},
		{name: "self-check fails", signed: signedVersion, offered: signedVersion, failSelfCheck: true},
		{name: "downgrade", signed: "0.9.800", offered: "0.9.800"},
		{name: "current", signed: runningVersion, offered: runningVersion},
		{name: "pending login refused", signed: signedVersion, offered: signedVersion, pendingLogin: true},
		{name: "restart marker", signed: signedVersion, offered: signedVersion,
			env: []string{"CODEX_WRAPPER_RESTARTED=1", "CLAUDE_WRAPPER_RESTARTED=1", "CGX_WRAPPER_RESTARTED=1", "CKX_WRAPPER_RESTARTED=1"}},
		{name: "restart depth", signed: signedVersion, offered: signedVersion,
			env: []string{"CODEX_WRAPPER_RESTART_DEPTH=3", "CLAUDE_WRAPPER_RESTART_DEPTH=3"}},
	}
	routes := []struct {
		golden  string
		command []string
	}{
		{"route_cdx_update.golden", []string{"cdx", "update"}},
		{"route_clx_update.golden", []string{"clx", "update"}},
		{"route_cgx_update.golden", []string{"cgx", "update"}},
		{"route_ckx_update.golden", []string{"ckx", "update"}},
		// The engine tick, as the host coordinator starts it.
		{"route_cdx_cron.golden", []string{"cdx", "--cron", "run"}},
		{"route_clx_cron.golden", []string{"clx", "--cron", "run"}},
		{"route_cgx_cron.golden", []string{"cgx", "--cron", "run"}},
		{"route_ckx_cron.golden", []string{"ckx", "--cron", "run"}},
		// A launch on a configuration older than a day repairs the wrapper
		// first (launchupdate).
		{"route_cdx_launch.golden", []string{"cdx", "--execute", "hello"}},
		{"route_clx_launch.golden", []string{"clx", "--execute", "hello"}},
		{"route_cgx_launch.golden", []string{"cgx", "--execute", "hello"}},
		{"route_ckx_launch.golden", []string{"ckx", "--execute", "hello"}},
	}
	for _, route := range routes {
		t.Run(route.golden, func(t *testing.T) {
			t.Parallel()
			engine := ""
			for name, alias := range aliases {
				if alias == route.command[0] {
					engine = name
				}
			}
			var golden strings.Builder
			for _, sc := range scenarios {
				golden.WriteString("=== " + sc.name + "\n")
				golden.WriteString(runRoute(t, key, original, hostname, engine, route.command, sc.signed, sc.offered, sc.otherDigest, sc.failSelfCheck, sc.pendingLogin, sc.env))
			}
			assertGolden(t, route.golden, golden.String())
		})
	}
}

func runRoute(t *testing.T, key configtest.Key, original []byte, hostname, engine string, command []string,
	signedVersionName, offeredVersion string, otherDigest, failSelfCheck, pendingLogin bool, env []string) string {
	t.Helper()
	const unsignedPath, signedPath = "/offered/cxx", "/signed/cxx"
	home := t.TempDir()
	bin := filepath.Join(home, "bin")
	for _, dir := range []string{bin, filepath.Join(home, "run")} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	installed := filepath.Join(bin, "cxx")
	if err := os.WriteFile(installed, original, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, alias := range aliases {
		if err := os.Symlink("cxx", filepath.Join(bin, alias)); err != nil {
			t.Fatal(err)
		}
	}
	record := filepath.Join(home, "continued")
	signed := recordingCandidate(signedVersionName, !failSelfCheck, record)
	unsigned := recordingCandidate(offeredVersion, true, record+".unsigned")
	f := &fleet{key: key, binaries: map[string][]byte{signedPath: signed, unsignedPath: unsigned}}

	var (
		mu       sync.Mutex
		requests []string
	)
	inner := f.ServeHTTP(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(raw))
		line := r.Method + " " + r.URL.Path
		if q := r.URL.Query().Get("engine"); q != "" {
			line += " engine=" + q
		}
		var body struct {
			Command string `json:"command"`
			Engine  string `json:"engine"`
			Wrapper string `json:"wrapper_version"`
			Probe   bool   `json:"probe"`
		}
		_ = json.Unmarshal(raw, &body)
		for _, kv := range [][2]string{{"command", body.Command}, {"engine", body.Engine}, {"wrapper_version", body.Wrapper}} {
			if kv[1] != "" {
				line += " " + kv[0] + "=" + kv[1]
			}
		}
		if body.Probe {
			line += " probe"
		}
		mu.Lock()
		requests = append(requests, line)
		mu.Unlock()
		if pendingLogin && r.URL.Path == "/auth" && body.Command == "store" {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"status":"error","code":"fixture","message":"store unavailable"}`))
			return
		}
		inner(w, r)
	}))
	defer server.Close()

	sha := digest(signed)
	if otherDigest {
		sha = digest(unsigned)
	}
	f.offer = map[string]any{"action": "update", "target_version": offeredVersion, "sha256": sha, "url": server.URL + unsignedPath}
	configFor := func(engine, version, sha string) config.Config {
		cfg := configtest.Config(engine, server.URL)
		cfg.Host.FQDN, cfg.Host.EnginesList = hostname, []string{"codex", "claude", "grok", "kimi"}
		cfg.Wrapper = config.Wrapper{Version: version, AutoUpdate: true, BinaryURL: server.URL + signedPath, BinarySHA256: sha}
		return cfg
	}
	f.signed = func(engine string) config.Config { return configFor(engine, signedVersionName, digest(signed)) }
	for name, alias := range aliases {
		key.Write(t, filepath.Join(home, ".config", "codex-orchestrator", alias+".json"), configFor(name, runningVersion, digest(original)))
	}
	native := filepath.Join(home, "native")
	if err := os.WriteFile(native, []byte("#!/bin/sh\necho 'native 9.9.9'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if pendingLogin {
		stamp := time.Now().UTC().Format(time.RFC3339)
		for path, body := range map[string]string{
			filepath.Join(home, ".codex", "auth.json"): `{"last_refresh":"` + stamp + `","tokens":{"access_token":"pending-local","refresh_token":"pending-refresh"}}`,
			filepath.Join(home, ".claude", ".credentials.json"): fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"pending-local","refreshToken":"pending-refresh","expiresAt":%d}}`,
				time.Now().Add(time.Hour).UnixMilli()),
		} {
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(bin, command[0]), command[1:]...)
	// Background maintenance a failure may request runs outside the route and
	// races it; CXX_BACKGROUND_MAINTENANCE=0 keeps it out.
	cmd.Env = append([]string{"CXX_BACKGROUND_MAINTENANCE=0", "HOME=" + home, "PATH=" + bin, "TMPDIR=" + os.TempDir(), "CXX_LAYOUT_LOCK_DIR=" + os.Getenv("CXX_LAYOUT_LOCK_DIR"), "XDG_RUNTIME_DIR=" + filepath.Join(home, "run"), "NO_COLOR=1", "CXX_CRON_COORDINATED=1", "CXX_CRON_ENGINE_ONLY=1",
		"CDX_CODEX_BIN=" + native, "CLX_CLAUDE_BIN=" + native, "CGX_GROK_BIN=" + native, "CKX_KIMI_BIN=" + native}, env...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	runErr := cmd.Run()
	if ctx.Err() != nil {
		t.Fatalf("%v timed out:\nstdout:\n%s\nstderr:\n%s", command, stdout.String(), stderr.String())
	}
	exit := 0
	if exitErr, ok := errors.AsType[*exec.ExitError](runErr); ok {
		exit = exitErr.ExitCode()
	} else if runErr != nil {
		t.Fatal(runErr)
	}

	now, err := os.ReadFile(installed)
	if err != nil {
		t.Fatal(err)
	}
	binary := "unchanged"
	switch digest(now) {
	case digest(signed):
		binary = "signed release"
	case digest(unsigned):
		binary = "offered release"
	case digest(original):
	default:
		binary = "other"
	}
	continued, _ := os.ReadFile(record)
	unsignedRun, _ := os.ReadFile(record + ".unsigned")

	normalize := func(s string) string {
		s = strings.ReplaceAll(s, server.URL, "<server>")
		s = strings.ReplaceAll(s, home, "<home>")
		s = strings.ReplaceAll(s, hostname, "<hostname>")
		s = regexp.MustCompile(`CXX_LAUNCH_UPDATED=[0-9]+`).ReplaceAllString(s, "CXX_LAUNCH_UPDATED=<pid>")
		s = regexp.MustCompile(`(?m)^time=\S+ `).ReplaceAllString(s, "time=<time> ")
		if slices.Contains(command, "--execute") {
			// A launch that goes on logs its session's background sync,
			// which races the session's end; it is not part of the route.
			s = regexp.MustCompile(`(?m)^time=<time> .*\n`).ReplaceAllString(s, "")
		}
		s = regexp.MustCompile(`\b[0-9a-f]{64}\b`).ReplaceAllStringFunc(s, func(sha string) string {
			switch sha {
			case digest(signed):
				return "<signed-sha>"
			case digest(unsigned):
				return "<offered-sha>"
			case digest(original):
				return "<installed-sha>"
			}
			return "<sha>"
		})
		return s
	}
	var b strings.Builder
	fmt.Fprintf(&b, "exit %d\nbinary %s\n", exit, binary)
	// Requests of the update path keep their order. Managed sync runs
	// concurrently, so only its set is pinned. Requests for the other engines
	// come from background work of a launch (configuration refresh, update
	// detection) that races its exit; they are not part of the route.
	mu.Lock()
	log := requests
	if slices.Contains(command, "--execute") {
		// A launch's update path ends with its probe, the login upload and
		// the download (and its phase reports); the launch and the maintenance it may start in the
		// background follow.
		for i, r := range log {
			if strings.HasSuffix(r, " probe") {
				end := i + 1
				for end < len(log) && (strings.Fields(log[end])[1] == signedPath || strings.Fields(log[end])[1] == unsignedPath ||
					strings.Fields(log[end])[1] == "/host/cxx-update/report" ||
					strings.Contains(log[end], "/auth command=store")) {
					end++
				}
				log = log[:end]
				break
			}
		}
	}
	var ordered, other []string
	for _, r := range log {
		path := strings.Fields(r)[1]
		switch {
		case strings.Contains(r, " engine=") && !strings.Contains(r+" ", " engine="+engine+" "):
		case path == "/auth" || path == "/cron/check" || path == "/cron/report" || path == "/wrapper/v2/config" || path == signedPath || path == unsignedPath:
			ordered = append(ordered, r)
		default:
			other = append(other, r)
		}
	}
	mu.Unlock()
	slices.Sort(other)
	for _, r := range ordered {
		b.WriteString("request " + r + "\n")
	}
	for _, r := range other {
		b.WriteString("other request " + r + "\n")
	}
	for _, part := range [][2]string{{"continued", string(continued)}, {"offered release ran", string(unsignedRun)}, {"stdout", stdout.String()}, {"stderr", stderr.String()}} {
		if part[1] == "" {
			continue
		}
		b.WriteString("--- " + part[0] + "\n" + part[1])
		if !strings.HasSuffix(part[1], "\n") {
			b.WriteString("\n")
		}
	}
	return normalize(b.String())
}
