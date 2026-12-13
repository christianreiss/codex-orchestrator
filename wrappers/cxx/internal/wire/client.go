// Package wire is the transport every engine's orchestrator client shares:
// the HTTP client with the host's API key and TLS policy, bounded retries,
// the error type and envelope, and the account binding each auth and
// bootstrap request carries. The persona packages keep only their typed
// requests and answers; endpoint shapes follow docs/interface-api.md.
package wire

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipv4"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
)

const defaultTimeout = 30 * time.Second

// Client wraps net/http with the per-host API key, retry logic, and a base URL.
// Persona clients are defined on this struct (`type Client wire.Client`), so
// its fields are theirs.
type Client struct {
	Pool      *accountpool.Context
	BaseURL   string
	APIKey    string
	HTTP      *http.Client
	UserAgent string
	Logger    *slog.Logger
}

type Options struct {
	BaseURL       string
	APIKey        string
	CABundlePath  string
	AllowInsecure bool
	Timeout       time.Duration
	Logger        *slog.Logger
}

// New builds the transport for one persona; userAgent names it.
func New(opts Options, userAgent string) (*Client, error) {
	if _, err := httpguard.BaseURL(opts.BaseURL); err != nil {
		return nil, err
	}

	tlsCfg := &tls.Config{InsecureSkipVerify: opts.AllowInsecure}
	if opts.CABundlePath != "" {
		pem, err := os.ReadFile(opts.CABundlePath)
		if err != nil {
			return nil, fmt.Errorf("read CA bundle: %w", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, errors.New("CA bundle contained no certificates")
		}
		tlsCfg.RootCAs = pool
	}

	timeout := opts.Timeout
	if timeout == 0 {
		timeout = defaultTimeout
	}

	transport := &http.Transport{
		DialContext:           ipv4.PreferDialContext(),
		TLSClientConfig:       tlsCfg,
		MaxIdleConns:          10,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: timeout,
	}
	return &Client{
		BaseURL:   strings.TrimRight(opts.BaseURL, "/"),
		APIKey:    opts.APIKey,
		HTTP:      &http.Client{Transport: communicator.Wrap(transport), Timeout: timeout, CheckRedirect: httpguard.Redirect},
		UserAgent: userAgent,
		Logger:    opts.Logger,
	}, nil
}

// Do executes a request with bounded exponential backoff. retries=0 means try
// exactly once. 5xx / network errors are retried; 4xx are returned immediately.
func (c *Client) Do(ctx context.Context, req *http.Request, retries int) (*http.Response, error) {
	base, err := httpguard.BaseURL(c.BaseURL)
	if err != nil || !httpguard.SameOrigin(req.URL, base) {
		if req.Body != nil {
			req.Body.Close()
		}
		return nil, errors.New("refusing authenticated request outside orchestrator origin")
	}
	if c.APIKey != "" {
		req.Header.Set("X-API-Key", c.APIKey)
	}
	if req.Header.Get("Accept") == "" {
		req.Header.Set("Accept", "application/json")
	}
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", c.UserAgent)
	}
	if req.Header.Get("X-Wrapper-Platform") == "" {
		req.Header.Set("X-Wrapper-Platform", runtime.GOOS+"-"+runtime.GOARCH)
	}
	req.Header.Set("X-Wrapper-Version", buildinfo.Version)
	communicator.SetAPIHeader(req.Header)
	communicator.SetUnattendedHeader(ctx, req.Header)

	return httpguard.Do(ctx, c.HTTP, req, retries, func(resp *http.Response, raw []byte) error {
		return &HTTPError{
			StatusCode: resp.StatusCode,
			Code:       ErrorCodeOf(raw),
			Scope:      ErrorScopeOf(raw),
			Method:     req.Method,
			Path:       req.URL.Path,
			Body:       strings.TrimSpace(string(raw)),
		}
	})
}

// Scope is how a persona's client finds its account binding.
type Scope struct {
	// Load reads the binding of a client built without a pool.
	Load func(baseURL string) *accountpool.Context
	// BindUnpooled lets a client built without a pool name the loaded
	// binding on its requests, not only observe the answer into it.
	BindUnpooled bool
}

// AccountBound is a typed request that carries the binding in its own
// fields. WithAccountBinding returns the request naming the binding, or
// false when this request must not name one.
type AccountBound interface {
	WithAccountBinding(accountID int64, sessionID string) (any, bool)
}

// JSON is a convenience for POSTing JSON and decoding a JSON response envelope.
// An /auth or /sync/bootstrap request names the scope's account binding, and a
// verified answer is observed into it.
func (c *Client) JSON(ctx context.Context, scope Scope, method, path string, in any, out any, retries int) error {
	pool := c.Pool
	if pool == nil && scope.BindUnpooled {
		pool = scope.load(c.BaseURL)
	}
	in = bind(pool, path, in)
	var body io.Reader
	if in != nil {
		buf, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(buf)
	}
	req, err := http.NewRequest(method, c.BaseURL+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.Do(ctx, req, retries)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return &HTTPError{
			StatusCode: resp.StatusCode,
			Code:       ErrorCodeOf(raw),
			Scope:      ErrorScopeOf(raw),
			Method:     method,
			Path:       path,
			Body:       strings.TrimSpace(string(raw)),
		}
	}
	if out == nil {
		return nil
	}
	raw, err := httpguard.ReadLimit(resp.Body, httpguard.MaxJSONBytes)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return err
	}
	observer := pool
	if observer == nil {
		observer = scope.load(c.BaseURL)
	}
	observer.Observe(path, raw)
	return nil
}

func (s Scope) load(baseURL string) *accountpool.Context {
	if s.Load == nil {
		return nil
	}
	return s.Load(baseURL)
}

// bind names the pool's binding on a request: a typed request in its own
// fields, an untyped body through the pool's injection.
func bind(pool *accountpool.Context, path string, in any) any {
	if bound, ok := in.(AccountBound); ok {
		account, session := pool.Binding()
		if named, ok := bound.WithAccountBinding(account, session); ok {
			return named
		}
	}
	return pool.Inject(path, in)
}

// HTTPError is returned by JSON-based calls when the server responds with a
// status >= 400. It carries the parsed error `code` so callers can branch on
// the stable machine-readable signal (e.g. insecure_pending) instead of
// string-matching the human message. Error() preserves the legacy
// "METHOD PATH -> STATUS: body" format other call sites already match on.
type HTTPError struct {
	StatusCode int
	Code       string
	// Scope qualifies Code where the server distinguishes one, today only
	// engine_disabled ("fleet" or "host"; empty on servers older than the
	// fleet engine switch, which always meant host).
	Scope  string
	Method string
	Path   string
	Body   string
}

func (e *HTTPError) Error() string {
	return fmt.Sprintf("%s %s -> %d: %s", e.Method, e.Path, e.StatusCode, e.Body)
}

// HTTPStatus lets packages that cannot import this one branch on the status.
func (e *HTTPError) HTTPStatus() int { return e.StatusCode }

// ErrorCode is the machine code for packages that cannot import this one
// (accountpool.SwitchErrorCode). Grok and Kimi commit switches through this
// client; without it no switch refusal of theirs was ever recognised.
func (e *HTTPError) ErrorCode() string { return e.Code }

func (e *HTTPError) OperatorHTTPResponse() operatorerror.HTTPResponse {
	return operatorerror.HTTPResponse{Status: e.StatusCode, Code: e.Code, Scope: e.Scope, Body: e.Body}
}

// ServerMessage extracts the human sentence from an orchestrator error body.
func (e *HTTPError) ServerMessage() string {
	var env struct {
		Message string `json:"message"`
		Error   any    `json:"error"`
	}
	if json.Unmarshal([]byte(e.Body), &env) == nil {
		if env.Message != "" {
			return env.Message
		}
		if nested, ok := env.Error.(map[string]any); ok {
			if m, _ := nested["message"].(string); m != "" {
				return m
			}
		}
		if m, ok := env.Error.(string); ok && m != "" {
			return m
		}
	}
	return e.Error()
}

// ErrorCodeOf pulls the machine code out of the orchestrator's error
// envelopes. Host sync routes normally use the standard top-level `code`
// field, but keep the OpenAI/Anthropic nested shape working too so callers can
// branch on stable codes across formatter changes.
func ErrorCodeOf(raw []byte) string {
	var env struct {
		Code  string `json:"code"`
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return ""
	}
	if env.Code != "" {
		return env.Code
	}
	return env.Error.Code
}

// ErrorScopeOf pulls the optional `scope` qualifier out of the same error
// envelopes ErrorCodeOf reads.
func ErrorScopeOf(raw []byte) string {
	var env struct {
		Scope string `json:"scope"`
		Error struct {
			Scope string `json:"scope"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return ""
	}
	if scope := strings.ToLower(strings.TrimSpace(env.Scope)); scope != "" {
		return scope
	}
	return strings.ToLower(strings.TrimSpace(env.Error.Scope))
}

// Auth statuses synthesized from a 403 engine_disabled refusal. "suspended"
// is the fleet-wide master switch (pause; nothing local is torn down) and
// "disabled" is host-level removal (the engine left this host's assignment).
const (
	AuthStatusSuspended = "suspended"
	AuthStatusDisabled  = "disabled"
)

// EngineDisabledScope reports whether err is the orchestrator's 403
// engine_disabled refusal and, if so, its scope. A body without a scope comes
// from a server that predates the fleet switch and always meant the host.
func EngineDisabledScope(err error) (string, bool) {
	var he *HTTPError
	if !errors.As(err, &he) || he.StatusCode != http.StatusForbidden || !strings.EqualFold(strings.TrimSpace(he.Code), "engine_disabled") {
		return "", false
	}
	if strings.EqualFold(he.Scope, config.EngineDisabledScopeFleet) {
		return config.EngineDisabledScopeFleet, true
	}
	return config.EngineDisabledScopeHost, true
}

// EngineDisabledStatusFromError maps a 403 engine_disabled refusal to the auth
// status the launch gate expects: AuthStatusSuspended for the fleet scope,
// AuthStatusDisabled for the host scope, "" for any other error.
func EngineDisabledStatusFromError(err error) string {
	scope, ok := EngineDisabledScope(err)
	switch {
	case !ok:
		return ""
	case scope == config.EngineDisabledScopeFleet:
		return AuthStatusSuspended
	default:
		return AuthStatusDisabled
	}
}

// InsecureStatusFromError maps the orchestrator's insecure-approval HTTP
// responses to the auth status the launch-gate decision engine expects:
//
//	423 insecure_pending  -> "insecure"        (enter the approval poll)
//	403 insecure_denied   -> "insecure-denied" (operator rejected)
//
// Returns "" for any other error, so callers fall through to their normal
// offline/error handling. This is what keeps an insecure host from being
// reported as "API offline" while it actually waits on operator approval.
func InsecureStatusFromError(err error) string {
	var he *HTTPError
	if !errors.As(err, &he) {
		return ""
	}
	switch {
	case he.StatusCode == http.StatusLocked && he.Code == "insecure_pending":
		return "insecure"
	case he.StatusCode == http.StatusForbidden && he.Code == "insecure_denied":
		return "insecure-denied"
	}
	return ""
}

// Envelope is the orchestrator's standard `{status, data, message?, errors?}` shape.
type Envelope[T any] struct {
	Status  string         `json:"status"`
	Message string         `json:"message,omitempty"`
	Data    T              `json:"data,omitempty"`
	Errors  map[string]any `json:"errors,omitempty"`
}
