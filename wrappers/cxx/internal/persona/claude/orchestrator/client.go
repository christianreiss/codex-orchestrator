// Package orchestrator is the HTTP client clx uses to talk to the orchestrator.
// Transport, retries, the error type and the account binding live in
// internal/wire; this package keeps clx's typed requests and answers.
package orchestrator

import (
	"context"
	"net/http"
	"os"
	"path/filepath"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/wire"
)

const userAgent = "clx/wrapper-v2"

// Client is clx's orchestrator client; its fields are wire.Client's.
type Client wire.Client

type Options = wire.Options

// HTTPError is the shared wire error; every persona returns the same type.
type HTTPError = wire.HTTPError

func New(opts Options) (*Client, error) {
	c, err := wire.New(opts, userAgent)
	return (*Client)(c), err
}

// scope is the Claude credential scope. A client built without a pool still
// carries this scope's binding: an /auth or /sync/bootstrap without
// account_id is answered for the server's default account, and observing
// that answer would rebind the scope.
var scope = wire.Scope{Load: loadScope, BindUnpooled: true}

func loadScope(baseURL string) *accountpool.Context {
	home, _ := os.UserHomeDir()
	directory := filepath.Join(home, ".claude")
	return accountpool.Load("claude", filepath.Join(directory, ".credentials.json"), baseURL)
}

func (c *Client) wire() *wire.Client { return (*wire.Client)(c) }

func (c *Client) Do(ctx context.Context, req *http.Request, retries int) (*http.Response, error) {
	return c.wire().Do(ctx, req, retries)
}

func (c *Client) JSON(ctx context.Context, method, path string, in any, out any, retries int) error {
	return c.wire().JSON(ctx, scope, method, path, in, out, retries)
}

func (c *Client) Get(ctx context.Context, path string, out any, retries int) error {
	return c.JSON(ctx, http.MethodGet, path, nil, out, retries)
}

func (c *Client) loadAccountPool() *accountpool.Context { return scope.Load(c.BaseURL) }

// WithAccountBinding names the scope's binding on a bootstrap that asks for
// auth; a content-only bootstrap names none.
func (r BundleRequest) WithAccountBinding(accountID int64, sessionID string) (any, bool) {
	if !r.IncludeAuth {
		return nil, false
	}
	r.AccountID, r.SessionID = accountID, sessionID
	return r, true
}

func parseErrorCode(raw []byte) string  { return wire.ErrorCodeOf(raw) }
func parseErrorScope(raw []byte) string { return wire.ErrorScopeOf(raw) }

// Auth statuses synthesized from a 403 engine_disabled refusal.
const (
	AuthStatusSuspended = wire.AuthStatusSuspended
	AuthStatusDisabled  = wire.AuthStatusDisabled
)

// EngineDisabledScope reports the scope of a 403 engine_disabled refusal.
func EngineDisabledScope(err error) (string, bool) { return wire.EngineDisabledScope(err) }

// EngineDisabledStatusFromError maps a 403 engine_disabled refusal to an auth status.
func EngineDisabledStatusFromError(err error) string { return wire.EngineDisabledStatusFromError(err) }

// InsecureStatusFromError maps the insecure-approval refusals to an auth status.
func InsecureStatusFromError(err error) string { return wire.InsecureStatusFromError(err) }
