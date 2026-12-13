package wire

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
)

func TestErrorEnvelopeParsers(t *testing.T) {
	for _, tc := range []struct{ body, code, scope string }{
		{`{"code":"engine_disabled","scope":" Fleet "}`, "engine_disabled", "fleet"},
		{`{"error":{"code":"insecure_pending","scope":"host"}}`, "insecure_pending", "host"},
		{`{"code":"top","error":{"code":"nested"}}`, "top", ""},
		{`not json`, "", ""},
	} {
		if got := ErrorCodeOf([]byte(tc.body)); got != tc.code {
			t.Errorf("%s: code %q, want %q", tc.body, got, tc.code)
		}
		if got := ErrorScopeOf([]byte(tc.body)); got != tc.scope {
			t.Errorf("%s: scope %q, want %q", tc.body, got, tc.scope)
		}
	}
}

type boundRequest struct {
	Auth      bool   `json:"auth"`
	AccountID int64  `json:"account_id,omitempty"`
	SessionID string `json:"session_id,omitempty"`
}

func (r boundRequest) WithAccountBinding(account int64, session string) (any, bool) {
	if !r.Auth {
		return nil, false
	}
	r.AccountID, r.SessionID = account, session
	return r, true
}

// A typed request names the binding only when it accepts one, and a client
// without a pool names and observes its scope's loaded binding.
func TestJSONBindsTypedRequestsAndObservesWithoutAPool(t *testing.T) {
	var sent map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent = nil
		_ = json.NewDecoder(r.Body).Decode(&sent)
		_, _ = w.Write([]byte(`{"account_id":9,"verification_state":"verified"}`))
	}))
	defer srv.Close()
	dir := t.TempDir()
	load := func(base string) *accountpool.Context {
		return accountpool.Load("fixture", filepath.Join(dir, "auth.json"), base)
	}
	c, err := New(Options{BaseURL: srv.URL}, "fixture/1")
	if err != nil {
		t.Fatal(err)
	}
	c.Pool = load(srv.URL)
	c.Pool.SessionID = "live"
	c.Pool.AccountID = 4
	for _, auth := range []bool{false, true} {
		if err := c.JSON(context.Background(), Scope{Load: load}, http.MethodPost, "/sync/bootstrap", boundRequest{Auth: auth}, &map[string]any{}, 0); err != nil {
			t.Fatal(err)
		}
		if auth != (sent["account_id"] == float64(4) && sent["session_id"] == "live") || (!auth && sent["account_id"] != nil) {
			t.Fatalf("auth=%v sent %v", auth, sent)
		}
	}
	c.Pool = nil
	for _, want := range []any{nil, float64(9)} {
		if err := c.JSON(context.Background(), Scope{Load: load}, http.MethodPost, "/auth", map[string]any{"command": "retrieve"}, &map[string]any{}, 0); err != nil {
			t.Fatal(err)
		}
		if sent["account_id"] != want {
			t.Fatalf("pool-less request named %v, want %v", sent["account_id"], want)
		}
		if id, _ := load(srv.URL).Binding(); id != 9 {
			t.Fatalf("pool-less answer not observed: binding %d", id)
		}
	}
}
