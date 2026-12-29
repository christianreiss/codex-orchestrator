//go:build !windows

package agentbus

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// headlessChildMarker runs one headless turn and returns what the launcher told
// the native process about being one.
func headlessChildMarker(t *testing.T, engine string) string {
	t.Helper()
	script, out := headlessProbe(t)
	headlessRun{Engine: engine, Prompt: "x", Dir: t.TempDir(), Executable: script}.run(context.Background())
	env, err := os.ReadFile(filepath.Join(out, "env"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range strings.Split(string(env), "\n") {
		if value, ok := strings.CutPrefix(entry, headlessTurnEnv+"="); ok {
			return value
		}
	}
	return ""
}

// Feedback 5a1fdd5c: a woken agent had finished its request and written its
// result when the Stop hook rang about another message. The answer to that ring
// ("the message did not come along") became the last message of the turn, so the
// requester got it instead of the result, with the outcome `unknown`.
func TestHeadlessTurnEndsWithItsOwnAnswer(t *testing.T) {
	headlessStores(t)
	waiting := &mailbox{
		Pending: []mailboxEntry{{MessageID: "next", Kind: "reply", DeliveryClass: "information", From: mailboxPeer{Alias: "Thekla"}}},
		Missed:  []mailboxEntry{{From: mailboxPeer{Address: "agent:gone"}, ExpiredAt: "2026-12-27T21:00:00Z"}},
	}
	for _, engine := range []string{config.EngineClaude, config.EngineKimi} {
		t.Run(engine, func(t *testing.T) {
			marker := headlessChildMarker(t, engine)
			t.Setenv("HOME", t.TempDir())
			t.Setenv(envSessionID, "5a1fdd5c-0000-4000-8000-000000000000")
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", engine)
			t.Setenv(headlessTurnEnv, marker)
			if stopBlocks(t, waiting, nil) {
				t.Fatal("a waiting message reopened a finished headless turn")
			}
			// Nothing was spent: the next turn still opens with the ring.
			var out bytes.Buffer
			if err := emitHook(&out, hookEventPrompt, waiting, nil); err != nil || !strings.Contains(out.String(), "message_id=next") || !strings.Contains(out.String(), "You missed") {
				t.Fatalf("the prompt no longer rings: %v %q", err, out.String())
			}
			t.Setenv(headlessTurnEnv, "")
			if !stopBlocks(t, waiting, nil) {
				t.Fatal("an attended turn lost its ring")
			}
		})
	}
}

// A Kimi turn whose Stop is let through has ended, so it must also be reported idle.
func TestHeadlessKimiStopReportsIdleInsteadOfRinging(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	t.Setenv(envSessionID, "kimi-headless")
	t.Setenv(headlessTurnEnv, "1")
	socket := filepath.Join(socketFixtureDir(t), "broker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	var idle atomic.Int32
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "activity-hook":
			idle.Add(1)
			_, _ = io.WriteString(w, "{}")
		case "mailbox":
			_, _ = io.WriteString(w, `{"pending":[{"message_id":"peer-pending","kind":"message","from":{"alias":"Peer","engine":"kimi"}}]}`)
		default:
			_, _ = io.WriteString(w, "{}")
		}
	})}
	go server.Serve(listener)
	defer server.Close()
	t.Setenv(envSocket, socket)
	var out, diag bytes.Buffer
	payload := `{"hook_event_name":"Stop","session_id":"` + testKimiID + `"}`
	if code := RunCommand([]string{"poll", "--hook", "Stop", "--dialect", "kimi"}, strings.NewReader(payload), &out, &diag, "test"); code != 0 || out.Len() != 0 || diag.Len() != 0 || idle.Load() != 1 {
		t.Fatalf("code=%d stdout=%q stderr=%q idle=%d", code, out.String(), diag.String(), idle.Load())
	}
}
