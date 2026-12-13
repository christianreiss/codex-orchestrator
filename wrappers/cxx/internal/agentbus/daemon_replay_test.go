package agentbus

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/google/uuid"
	"golang.org/x/net/websocket"
)

func TestDaemonReplayProcessHelper(t *testing.T) {
	if os.Getenv("CXX_DAEMON_REPLAY_CHILD") != "1" {
		t.Skip("subprocess helper")
	}
	daemonExecutable = func() (string, error) { return os.Getenv("CXX_DAEMON_REPLAY_NATIVE"), nil }
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := runHostDaemon(ctx, "replay-test", os.Stdout, os.Stderr); err != nil {
		t.Fatal(err)
	}
}

// daemonReplayServer offers one operation once and loses the first completion
// acknowledgement together with the connection.
type daemonReplayServer struct {
	op                   daemonOperation
	settings             daemonSettings
	accepts, completions atomic.Int32
	delivered            atomic.Bool
	acknowledged         chan struct{}
	errors               chan error
}

func (f *daemonReplayServer) check(err error) {
	if err != nil {
		select {
		case f.errors <- err:
		default:
		}
	}
}

func (f *daemonReplayServer) handle(ws *websocket.Conn) {
	defer ws.Close()
	for {
		var call struct {
			Type, ID string
			Payload  json.RawMessage
		}
		if websocket.JSON.Receive(ws, &call) != nil {
			return
		}
		send := func(value any) { f.check(websocket.JSON.Send(ws, value)) }
		reply := func(result any) { send(map[string]any{"id": call.ID, "result": result}) }
		var claimed struct {
			Operation string       `json:"operation_id"`
			Claim     string       `json:"claim_id"`
			Result    daemonResult `json:"result"`
		}
		if call.Type == "accept" || call.Type == "complete" {
			if err := json.Unmarshal(call.Payload, &claimed); err != nil {
				f.check(err)
				return
			}
			if claimed.Operation != f.op.ID || claimed.Claim != f.op.Claim {
				f.check(fmt.Errorf("%s changed the durable claim identity", call.Type))
				return
			}
		}
		switch call.Type {
		case "hello":
			reply(map[string]any{"settings": f.settings})
			if f.delivered.CompareAndSwap(false, true) {
				send(map[string]any{"type": "operation", "operation": f.op})
			}
		case "accept":
			f.accepts.Add(1)
			reply(map[string]bool{"accepted": true})
		case "complete":
			if claimed.Result.Status != "completed" || claimed.Result.Reply != "hello" || claimed.Result.Upstream != f.op.Upstream {
				f.check(fmt.Errorf("completion changed: %+v", claimed))
				return
			}
			if f.completions.Add(1) == 1 {
				return
			}
			reply(map[string]bool{"accepted": true})
			select {
			case f.acknowledged <- struct{}{}:
			default:
			}
		default:
			reply(map[string]any{"settings": f.settings})
		}
	}
}

// The daemon process runs one accepted operation exactly once: it holds the
// native session's writer lock while the engine runs, keeps the result in its
// journal when the acknowledgement is lost, and reports that same result again
// after reconnecting instead of repeating the work.
func TestDaemonReportsALostCompletionAgainWithoutRepeatingTheWork(t *testing.T) {
	if runtime.GOOS != "linux" || testing.Short() {
		t.Skip("Linux daemon process fixture")
	}
	t.Parallel()
	root := t.TempDir()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(pub)
	key := base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	helper := filepath.Join(root, "daemon-helper")
	args := append([]string{"test", "-c", "-o", helper, "-ldflags", "-X github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing.buildPublicKeyB64=" + key}, raceFlag...)
	if out, err := exec.Command("go", append(args, ".")...).CombinedOutput(); err != nil {
		t.Fatalf("helper build: %v %s", err, out)
	}
	engines := []string{"codex", "claude", "grok", "kimi"}
	for _, engine := range engines {
		t.Run(engine, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			fixture := &daemonReplayServer{
				op:           daemonOperation{ID: uuid.NewString(), Claim: uuid.NewString(), Session: uuid.NewString(), Engine: engine, Cwd: home, Title: "test", Prompt: "hello", Upstream: headlessNativeID(engine)},
				settings:     daemonSettings{Enabled: true, Username: currentUserName(), MaxParallel: 1},
				acknowledged: make(chan struct{}, 1), errors: make(chan error, 8),
			}
			store := map[string]string{"codex": "codex", "claude": ".claude", "grok": ".grok", "kimi": ".kimi-code"}[engine]
			writeNativeSession(t, filepath.Join(home, store, headlessTranscript(engine)))
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/host/daemon/connect":
					websocket.Handler(fixture.handle).ServeHTTP(w, r)
				case "/host/daemon/config":
					json.NewEncoder(w).Encode(fixture.settings)
				case "/host/agent-relays/register":
					w.WriteHeader(http.StatusNotFound)
				default:
					fixture.check(fmt.Errorf("unexpected API request: %s %s", r.Method, r.URL.Path))
					w.WriteHeader(http.StatusInternalServerError)
				}
			}))
			defer upstream.Close()
			binDir := filepath.Join(home, "bin")
			if err := os.Mkdir(binDir, 0700); err != nil {
				t.Fatal(err)
			}
			script := `#!/bin/sh
[ "$CXX_DAEMON_NATIVE_WRITER_ID" = "$CXX_DAEMON_REPLAY_NATIVE_ID" ] || exit 47
printf '%s\n' "$1" >> "$CXX_DAEMON_REPLAY_ROOT/launches"
while [ ! -f "$CXX_DAEMON_REPLAY_ROOT/release" ]; do sleep 0.02; done
case "$1" in
 codex) printf '%s\n' '{"type":"thread.started","thread_id":"11111111-1111-4111-8111-111111111111"}' '{"type":"item.completed","item":{"type":"agent_message","text":"hello"}}' ;;
 claude) printf '%s\n' '{"result":"hello","session_id":"11111111-1111-4111-8111-111111111111","subtype":"success"}' ;;
 kimi) printf '%s\n' '{"role":"assistant","content":"hello"}' '{"role":"meta","type":"session.resume_hint","session_id":"session_11111111-1111-4111-8111-111111111111"}' ;;
 grok) printf '%s\n' '{"text":"hello","sessionId":"11111111-1111-4111-8111-111111111111","stopReason":"end_turn"}' ;;
esac
`
			native := filepath.Join(binDir, "native-fixture")
			if err := os.WriteFile(native, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			env := []string{"HOME=" + home, "XDG_RUNTIME_DIR=" + t.TempDir(), "PATH=" + binDir + ":/usr/bin:/bin", "CXX_DAEMON_REPLAY_CHILD=1", "CXX_DAEMON_REPLAY_NATIVE=" + native, "CXX_DAEMON_REPLAY_ROOT=" + home, "CXX_DAEMON_REPLAY_NATIVE_ID=" + fixture.op.Upstream, "CODEX_HOME=" + filepath.Join(home, "codex"), "CLAUDE_CONFIG_DIR=" + filepath.Join(home, "claude"), "CGX_HOME=" + filepath.Join(home, "grok"), "KIMI_CODE_HOME=" + filepath.Join(home, ".kimi-code")}
			for _, e := range engines {
				if err := os.Symlink(native, filepath.Join(binDir, e)); err != nil {
					t.Fatal(err)
				}
				cfg := config.Config{SchemaVersion: 1, Engine: e, IssuedAt: time.Now().UTC().Format(time.RFC3339), Orchestrator: config.Orchestrator{BaseURL: upstream.URL, APIKey: "fixture-key", InstallationID: "fixture"}, Host: config.Host{ID: 1, FQDN: "fixture.example", Secure: true}, Wrapper: config.Wrapper{Version: "replay-test", Track: "stable", BinaryURL: upstream.URL + "/download", BinarySHA256: strings.Repeat("0", 64)}}
				cfg.AgentMessaging = config.AgentMessaging{Enabled: true, RelayPollSeconds: 1, QueuedTTLSeconds: 300}
				path := filepath.Join(home, e+".json")
				raw, _ := json.Marshal(cfg)
				if err := os.WriteFile(path, raw, 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path+".sig", ed25519.Sign(priv, raw), 0600); err != nil {
					t.Fatal(err)
				}
				env = append(env, map[string]string{"codex": "CDX_CONFIG_PATH", "claude": "CLX_CONFIG_PATH", "grok": "CGX_CONFIG_PATH", "kimi": "CKX_CONFIG_PATH"}[e]+"="+path)
			}
			log, err := os.Create(filepath.Join(home, "daemon.log"))
			if err != nil {
				t.Fatal(err)
			}
			defer log.Close()
			cmd := exec.Command(helper, "-test.run=^TestDaemonReplayProcessHelper$", "-test.timeout=35s")
			cmd.Env, cmd.Stdout, cmd.Stderr = env, log, log
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			exited := make(chan struct{})
			go func() { _ = cmd.Wait(); close(exited) }()
			t.Cleanup(func() {
				_ = cmd.Process.Signal(syscall.SIGTERM)
				select {
				case <-exited:
				case <-time.After(3 * time.Second):
					_ = cmd.Process.Kill()
					<-exited
				}
			})
			wait := func(what string, check func() bool) {
				t.Helper()
				deadline := time.Now().Add(20 * time.Second)
				for !check() {
					select {
					case err := <-fixture.errors:
						t.Fatal(err)
					case <-exited:
						out, _ := os.ReadFile(log.Name())
						t.Fatalf("daemon exited while waiting for %s: %s", what, out)
					case <-time.After(30 * time.Millisecond):
					}
					if time.Now().After(deadline) {
						out, _ := os.ReadFile(log.Name())
						t.Fatalf("no %s: accepts=%d completions=%d log=%s", what, fixture.accepts.Load(), fixture.completions.Load(), out)
					}
				}
			}
			wait("native launch", func() bool { _, err := os.Stat(filepath.Join(home, "launches")); return err == nil })
			locks, err := filepath.Glob(filepath.Join(home, ".cxx", "agent", "locks", engine+"-*.lock"))
			if err != nil || len(locks) != 1 {
				t.Fatalf("native writer lease missing: %v %v", locks, err)
			}
			if contender, err := ipc.TryAcquireExclusivePath(locks[0]); err == nil {
				contender.Release()
				t.Fatal("another writer entered the accepted native session")
			} else if !errors.Is(err, ipc.ErrHeld) {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(home, "release"), nil, 0600); err != nil {
				t.Fatal(err)
			}
			wait("acknowledged completion", func() bool {
				select {
				case <-fixture.acknowledged:
					return true
				default:
					return false
				}
			})
			wait("cleared journal", func() bool {
				_, err := os.Stat(filepath.Join(home, ".cxx", "daemon", fixture.op.ID+".json"))
				return errors.Is(err, os.ErrNotExist)
			})
			launches, err := os.ReadFile(filepath.Join(home, "launches"))
			if err != nil {
				t.Fatal(err)
			}
			if strings.TrimSpace(string(launches)) != engine || fixture.accepts.Load() != 1 || fixture.completions.Load() != 2 {
				t.Fatalf("work was repeated or lost: launches=%q accepts=%d completions=%d", launches, fixture.accepts.Load(), fixture.completions.Load())
			}
			contender, err := ipc.TryAcquireExclusivePath(locks[0])
			if err != nil {
				t.Fatalf("native writer lease did not drain: %v", err)
			}
			contender.Release()
			select {
			case err := <-fixture.errors:
				t.Fatal(err)
			default:
			}
		})
	}
}
