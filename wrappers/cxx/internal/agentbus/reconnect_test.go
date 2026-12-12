package agentbus

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/backoff"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"golang.org/x/net/websocket"
)

// recordReconnects replaces the wait of every reconnect loop. It ends ctx once
// enough says so.
func recordReconnects(t *testing.T, cancel context.CancelFunc, enough func([]time.Duration) bool) func() []time.Duration {
	t.Helper()
	var mu sync.Mutex
	var delays []time.Duration
	old := reconnectWait
	t.Cleanup(func() { reconnectWait = old })
	reconnectWait = func(ctx context.Context, delay time.Duration) bool {
		if ctx.Err() != nil {
			return false // the loop is ending; this is no reconnect
		}
		mu.Lock()
		delays = append(delays, delay)
		done := enough(delays)
		mu.Unlock()
		if done {
			cancel()
		}
		return waitContext(ctx, time.Millisecond)
	}
	return func() []time.Duration {
		mu.Lock()
		defer mu.Unlock()
		return append([]time.Duration(nil), delays...)
	}
}

func TestReconnectLoopsHonourTheServersHint(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusTooManyRequests, Header: http.Header{"Retry-After": {"42"}}, Body: io.NopCloser(strings.NewReader(`{"code":"rate_limited"}`))}, nil
	})}}
	for name, loop := range map[string]func(context.Context){
		"receiver": func(ctx context.Context) {
			r := &autoReceiver{client: client, tracker: newChannelTracker(client)}
			r.output = &mcpWriter{w: io.Discard}
			r.run(ctx, io.Discard)
		},
		"channel pump": func(ctx context.Context) {
			runChannelPump(ctx, client, &mcpWriter{w: io.Discard}, io.Discard, newChannelTracker(client))
		},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			delays := recordReconnects(t, cancel, func(d []time.Duration) bool { return len(d) >= 3 })
			loop(ctx)
			got := delays()
			if len(got) < 3 {
				t.Fatalf("only %d reconnects", len(got))
			}
			for _, delay := range got {
				if delay < 42*time.Second || delay > 48*time.Second {
					t.Fatalf("waited %v after Retry-After: 42", delay)
				}
			}
		})
	}
}

// A daemon that lives through many API deploys must come back from the last one
// as quickly as from the first.
func TestDaemonReconnectStartsOverAfterAHealthyConnection(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	oldStable, oldConfigs := backoff.Stable, workerLoadConfigs
	t.Cleanup(func() { backoff.Stable, workerLoadConfigs = oldStable, oldConfigs })
	backoff.Stable = 0
	mux := http.NewServeMux()
	settings := map[string]any{"enabled": true, "username": currentUserName(), "max_parallel": 1}
	mux.HandleFunc("/host/daemon/config", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(settings)
	})
	mux.Handle("/host/daemon/connect", websocket.Handler(func(ws *websocket.Conn) {
		defer ws.Close()
		var hello map[string]any
		if websocket.JSON.Receive(ws, &hello) == nil {
			_ = websocket.JSON.Send(ws, map[string]any{"id": hello["id"], "type": "result", "result": map[string]any{"settings": settings}})
		}
	}))
	// The peer relay loop of the same daemon is refused with a hint of its own.
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "100")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	seed := &config.Config{Engine: "codex", Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "test-key"}}
	workerLoadConfigs = func() (map[string]*config.Config, *config.Config, error) {
		return map[string]*config.Config{"codex": seed}, seed, nil
	}
	split := func(all []time.Duration) (daemon, peers []time.Duration) {
		for _, delay := range all {
			if delay >= 100*time.Second {
				peers = append(peers, delay)
			} else {
				daemon = append(daemon, delay)
			}
		}
		return daemon, peers
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	delays := recordReconnects(t, cancel, func(all []time.Duration) bool {
		daemon, peers := split(all)
		return len(daemon) >= 10 && len(peers) >= 1
	})
	if err := runHostDaemon(ctx, "test", io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	daemon, peers := split(delays())
	if len(daemon) < 10 || len(peers) == 0 {
		t.Fatalf("daemon reconnects %v, peer relay reconnects %v", daemon, peers)
	}
	for _, delay := range daemon {
		if delay > relayRetryFirst {
			t.Fatalf("a daemon that had been connected waited %v: %v", delay, daemon)
		}
	}
}
