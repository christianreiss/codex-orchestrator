package kimi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
)

func TestExecutePromptReachesEveryKimiAsWritten(t *testing.T) {
	dir := t.TempDir()
	cli := filepath.Join(dir, "kimi")
	if err := os.WriteFile(cli, []byte("#!/bin/sh\nprintf '%s|' \"$@\"\ncat\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	words := []string{"--auto", "- item\n--two"}
	for version, want := range map[string]string{
		"2.10.0": "--prompt=--auto - item\n--two|--output-format|stream-json|",
		"2.11.0": "-p|--stdin|--output-format|stream-json|--auto - item\n--two",
	} {
		args, stdin := launchInput(options{command: "execute", args: words})
		args, err := native.PromptArgs(version, args, stdin)
		if err != nil {
			t.Fatal(err)
		}
		var stdout, stderr bytes.Buffer
		if code := execute(context.Background(), cli, args, os.Environ(), stdin, &stdout, &stderr); code != 0 || stdout.String() != want {
			t.Fatalf("Kimi %s: code %d, got %q, want %q, stderr %s", version, code, stdout.String(), want, stderr.String())
		}
	}
	args, stdin := launchInput(options{command: "run", args: []string{"-c"}})
	if !reflect.DeepEqual(args, []string{"-c"}) || stdin != io.Reader(os.Stdin) {
		t.Fatalf("interactive launch changed: %q", args)
	}
}

// The whole launch: a prompt that starts with "-" and arrives on ckx's stdin, as
// worker and daemon send it, or as the words of --execute.
func TestLaunchPicksThePromptChannelOfTheInstalledKimi(t *testing.T) {
	const text = "- list item\n--two"
	digest := sha256.Sum256([]byte("fixture-access"))
	expires := time.Now().Add(time.Hour)
	auth := map[string]any{"kimi_code": map[string]any{"access_token": "fixture-access", "refresh_token": "", "expires_at": 0, "expires_in": 0, "scope": "kimi-code", "token_type": "Bearer"},
		"device_id": strings.Repeat("a", 32), "base_url": "https://api.kimi.com/coding/v1", "oauth_host": "https://auth.kimi.com"}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/auth":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "available", "account_pool": true, "verification_state": "verified"})
		case "/auth/sessions":
			_ = json.NewEncoder(w).Encode(map[string]any{"account_id": 7001, "session_id": body["session_id"], "verification_state": "verified", "auth": auth, "canonical_generation": 17,
				"access_token_digest": hex.EncodeToString(digest[:]), "access_expires_at": expires.UTC().Format(time.RFC3339Nano)})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer server.Close()
	for version, want := range map[string]string{
		"2.10.0": "<--prompt=" + text + ">\nstdin:",
		"2.11.0": "<-p>\n<--stdin>\nstdin:" + text,
	} {
		for _, execute := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s execute=%v", version, execute), func(t *testing.T) {
				dir := t.TempDir()
				t.Setenv("HOME", dir)
				t.Setenv("KIMI_CODE_HOME", filepath.Join(dir, "kimi"))
				t.Setenv("XDG_RUNTIME_DIR", dir)
				for _, key := range []string{"CXX_AGENT_MESSAGING_ADDRESS", "CXX_REBOOT_REQUEST_ID", "CXX_DAEMON_OPERATION_ID"} {
					t.Setenv(key, "")
				}
				cli := filepath.Join(dir, "kimi-cli")
				script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo '" + version + "'; exit 0; fi\n" +
					"for arg in \"$@\"; do case \"$arg\" in --output-format|stream-json) ;; *) printf '<%s>\\n' \"$arg\" ;; esac; done\nprintf stdin:\ncat\n"
				if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
					t.Fatal(err)
				}
				t.Setenv("CKX_KIMI_BIN", cli)
				cfg := &config.Config{Engine: config.EngineKimi, Host: config.Host{Secure: true}, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture-host-key"}}
				client, err := newClient(cfg)
				if err != nil {
					t.Fatal(err)
				}
				launch := []string{"--skip-boot", "run", "--output-format", "stream-json", "-p", "--stdin"}
				if execute {
					launch = []string{"--skip-boot", "--execute", text}
				}
				o, err := parse(launch)
				if err != nil {
					t.Fatal(err)
				}
				input := filepath.Join(dir, "input")
				if err := os.WriteFile(input, []byte(map[bool]string{false: text, true: "not the prompt"}[execute]), 0o600); err != nil {
					t.Fatal(err)
				}
				file, err := os.Open(input)
				if err != nil {
					t.Fatal(err)
				}
				defer file.Close()
				terminal := os.Stdin
				os.Stdin = file
				defer func() { os.Stdin = terminal }()
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				var stdout, stderr bytes.Buffer
				code, err := run(ctx, cfg, client, o, &stdout, &stderr)
				if code != 0 || err != nil || stdout.String() != want {
					t.Fatalf("code %d, %v, got %q, want %q, stderr %s", code, err, stdout.String(), want, stderr.String())
				}
			})
		}
	}
}

// Needs only a native binary and a loopback provider, no credential. Run it
// with the newest release and with one older than 2.11.0.
func TestKimiNativePromptCanary(t *testing.T) {
	binary := os.Getenv("CXX_KIMI_CANARY_BIN")
	if binary == "" {
		t.Skip("set CXX_KIMI_CANARY_BIN to test the real Kimi CLI with a local mock provider")
	}
	version, err := native.ProbeVersion(context.Background(), binary)
	if err != nil {
		t.Fatal(err)
	}
	mark := fmt.Sprintf("prompt-canary-%d", time.Now().UnixNano())
	var mu sync.Mutex
	var asked []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		asked = append(asked, string(body))
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Probe complete.\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	// Kimi renames its process while it starts, so the list is read all along.
	watch := func() func() bool {
		done, result := make(chan struct{}), make(chan bool)
		go func() {
			listed := false
			for {
				lines, _ := filepath.Glob("/proc/[0-9]*/cmdline")
				for _, line := range lines {
					raw, _ := os.ReadFile(line)
					listed = listed || bytes.Contains(raw, []byte(mark))
				}
				select {
				case <-done:
					result <- listed
					return
				case <-time.After(10 * time.Millisecond):
				}
			}
		}()
		return func() bool { close(done); return <-result }
	}
	home := t.TempDir()
	config := fmt.Sprintf("default_model = \"probe\"\ntelemetry = false\n[providers.probe]\ntype = \"openai\"\napi_key = \"synthetic-probe\"\nbase_url = %q\n[models.probe]\nprovider = \"probe\"\nmodel = \"probe\"\nmax_context_size = 1000000\n", server.URL+"/v1")
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	env := []string{"PATH=" + os.Getenv("PATH"), "HOME=" + home, "KIMI_CODE_HOME=" + home, "KIMI_DISABLE_TELEMETRY=1", "KIMI_CODE_NO_AUTO_UPDATE=1"}
	for name, text := range map[string]string{
		"dash": "- " + mark, "option": "--auto " + mark, "lines": "- " + mark + "\n--two\n'three' \"four\" $(five)\n", "long": "- " + mark + strings.Repeat("界", 100000),
	} {
		file := filepath.Join(t.TempDir(), "prompt")
		if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, source := range []string{"--stdin", "--file=" + file} {
			t.Run(name+strings.SplitN(source, "=", 2)[0], func(t *testing.T) {
				mu.Lock()
				asked = nil
				mu.Unlock()
				var stdin io.Reader = strings.NewReader(text)
				args, err := native.PromptArgs(version, []string{"--output-format", "stream-json", "-p", source}, stdin)
				if name == "long" && !native.ReadsPromptInput(version) {
					if err != native.ErrPromptTooLong {
						t.Fatalf("Kimi %s got a long prompt: %v", version, err)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
				defer cancel()
				var stdout, stderr bytes.Buffer
				seen := watch()
				code := execute(ctx, binary, args, env, stdin, &stdout, &stderr)
				listed := seen()
				if code != 0 || !strings.Contains(stdout.String(), "Probe complete.") {
					t.Fatalf("code %d: %s%s", code, stdout.String(), stderr.String())
				}
				mu.Lock()
				defer mu.Unlock()
				var sent bool
				for _, body := range asked {
					var request struct {
						Messages []struct{ Content json.RawMessage } `json:"messages"`
					}
					_ = json.Unmarshal([]byte(body), &request)
					for _, message := range request.Messages {
						var plain string
						var parts []struct{ Text string }
						_ = json.Unmarshal(message.Content, &plain)
						_ = json.Unmarshal(message.Content, &parts)
						for _, part := range parts {
							sent = sent || part.Text == text
						}
						sent = sent || plain == text
					}
				}
				if !sent {
					t.Fatal("the prompt did not arrive as written")
				}
				if listed == native.ReadsPromptInput(version) {
					t.Fatalf("Kimi %s: prompt in the process list: %v", version, listed)
				}
			})
		}
	}
}
