package orchestrator

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"testing"
)

// Claude's TestJSONWithoutPoolCarriesTheScopeBinding for cdx: an /auth store
// from a client built without a pool must still name the scope's account,
// or the server answers for its default account.
func TestJSONWithoutPoolCarriesTheScopeBinding(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	var sent map[string]any
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&sent)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "valid", "account_id": 8, "verification_state": "verified"})
	})
	bound := c.loadAccountPool()
	bound.Observe("/auth", []byte(`{"account_id":8,"verification_state":"verified"}`))
	if c.Pool != nil {
		t.Fatal("fixture must start without a pool")
	}
	if _, err := c.AuthStore(context.Background(), json.RawMessage(`{"tokens":{}}`)); err != nil {
		t.Fatalf("store: %v", err)
	}
	if sent["account_id"] != float64(8) {
		t.Fatalf("request did not carry the binding: %v", sent["account_id"])
	}
}

// The bootstrap that asks for auth names the scope's binding (and the lease's
// session), with or without a pool; a content-only bootstrap names none.
func TestSyncBootstrapSendsBindingOnlyForAuth(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", "")
	var sent map[string]any
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		sent = nil
		if err := json.NewDecoder(r.Body).Decode(&sent); err != nil {
			t.Error(err)
		}
		_, _ = io.WriteString(w, `{"status":"ok"}`)
	})
	bound := c.loadAccountPool()
	bound.Observe("/auth", []byte(`{"account_id":8,"verification_state":"verified"}`))
	for _, leased := range []bool{false, true} {
		if leased {
			c.Pool = bound
			c.Pool.SessionID = "live-session"
		}
		for _, includeAuth := range []bool{false, true} {
			if _, err := c.SyncBootstrap(context.Background(), BundleRequest{IncludeAuth: includeAuth}); err != nil {
				t.Fatal(err)
			}
			var account, session any
			if includeAuth {
				account = float64(8)
				if leased {
					session = "live-session"
				}
			}
			if sent["account_id"] != account || sent["session_id"] != session {
				t.Fatalf("leased=%v includeAuth=%v: account=%v session=%v", leased, includeAuth, sent["account_id"], sent["session_id"])
			}
		}
	}
}
