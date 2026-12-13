// Package orchestrator is the HTTP client cdx uses to talk to the central
// orchestrator; cgx and ckx use it too. Transport, retries, the error type
// and the account binding live in internal/wire; this package keeps the
// typed requests and answers. Endpoint shapes follow the Node API contracts
// in docs/interface-api.md.
package orchestrator

import (
	"context"
	"net/http"
	"os"
	"path/filepath"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/wire"
)

const userAgent = "cdx/wrapper-v2"

// Client wraps net/http with the per-host API key, retry logic, and a base
// URL; its fields are wire.Client's.
type Client wire.Client

type Options = wire.Options

// HTTPError is the shared wire error; every persona returns the same type.
type HTTPError = wire.HTTPError

// Envelope is the orchestrator's standard `{status, data, message?, errors?}` shape.
type Envelope[T any] = wire.Envelope[T]

func New(opts Options) (*Client, error) {
	c, err := wire.New(opts, userAgent)
	return (*Client)(c), err
}

// scope is the Codex credential scope. Grok and Kimi clients always carry
// their own engine's pool, so they never fall back to it.
var scope = wire.Scope{Load: loadScope}

func loadScope(baseURL string) *accountpool.Context {
	home, _ := os.UserHomeDir()
	directory := filepath.Join(home, ".codex")
	if override := os.Getenv("CODEX_HOME"); override != "" {
		directory = override
	}
	return accountpool.Load("codex", filepath.Join(directory, "auth.json"), baseURL)
}

func (c *Client) wire() *wire.Client { return (*wire.Client)(c) }

// Do executes a request with bounded exponential backoff. retries=0 means try
// exactly once. 5xx / network errors are retried; 4xx are returned immediately.
func (c *Client) Do(ctx context.Context, req *http.Request, retries int) (*http.Response, error) {
	return c.wire().Do(ctx, req, retries)
}

// JSON is a convenience for POSTing JSON and decoding a JSON response envelope.
func (c *Client) JSON(ctx context.Context, method, path string, in any, out any, retries int) error {
	return c.wire().JSON(ctx, scope, method, path, in, out, retries)
}

// Get is a convenience wrapper for GET requests returning a parsed body.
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
