package grok

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeengine"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
	"github.com/pelletier/go-toml"
)

const AuthSocketEnv = "CXX_GROK_AUTH_SOCKET"
const OfficialClientID = "b1a00492-073a-47ea-816f-4c329264a828"
const OfficialScope = "https://auth.x.ai::" + OfficialClientID

type Credential struct {
	Key        string    `json:"key"`
	AuthMode   string    `json:"auth_mode"`
	CreateTime time.Time `json:"create_time"`
	ExpiresAt  time.Time `json:"expires_at"`
	Issuer     string    `json:"oidc_issuer"`
	ClientID   string    `json:"oidc_client_id,omitempty"`
	UserID     string    `json:"user_id"`
}
type Projection struct {
	Status              string          `json:"status"`
	Auth                json.RawMessage `json:"auth"`
	AccountID           int64           `json:"account_id"`
	VerificationState   string          `json:"verification_state"`
	CanonicalGeneration int64           `json:"canonical_generation"`
	AccessTokenDigest   string          `json:"access_token_digest"`
	ExpiresAt           string          `json:"expires_at"`
	AccountPool         bool            `json:"account_pool"`
}
type issuance struct {
	Generation int64     `json:"canonical_generation"`
	Digest     string    `json:"access_token_digest"`
	ExpiresAt  time.Time `json:"expires_at"`
}

// Runtime's provider secrets are access-only and never leave its owned directory.
// The original native home contributes explicitly selected authored/history paths.
type Runtime struct {
	Dir, Home, BaseHome, AuthPath, Socket string
	Client                                *orchestrator.Client
	Pool                                  *accountpool.Context
	mu                                    sync.Mutex
	issued                                []issuance
	server                                *http.Server
	listener                              net.Listener
	// Keep process overlays out of config.toml: native filters this layer and
	// deliberately reads several security gates from the disk layers only.
	overlay          string
	sessionLease     *ipc.Lock
	privateDirectory *PrivateDirectory
	// Warnings are launch notices for degraded but working private homes.
	Warnings []string

	// nativeAccountID is the account whose projection is in AuthPath (r.mu).
	// issued belongs to its generation lineage. While it differs from the
	// pool binding (a live switch committed, its write outstanding) the
	// broker serves no token: native must not combine one account's profile
	// with another's bearer.
	nativeAccountID int64
	// liveSwitch: this launch advertises live account switching (set once
	// before the broker starts).
	liveSwitch bool
}

// Native home assets carried into the private GROK_HOME, decided against the
// Grok Build 1.0.50 and 1.0.70 home contract (docs/interface-cgx.md).
var (
	// Shared by directory link: user-authored content or native state that
	// must persist; no native sandbox profile refuses these links.
	runtimeLinkedAssets = []string{"sessions", "worktrees", "memory", "memory-v2", "rules", "skills", "commands", "personas", "roles", "agents", "plugins", "installed-plugins", "plugin-data", "marketplace-cache", "workflows"}
	// Built-in bundle caches stay linked so updates persist, but every
	// write-denying sandbox profile refuses a linked cache; see Configure.
	runtimeBundleAssets = []string{"bundled", "bundles"}
	// Read-only snapshots. Native replaces these by atomic rename and a
	// sandbox requires real files, so a link would neither persist nor start.
	// Trust, grants and policy decided in a private session are never written
	// back to the operator's store; auth, credentials and account-bound sync
	// caches are never carried. keybindings.toml (1.0.93 `features.keybindings`,
	// read at launch) is user-authored like pager.toml.
	runtimeCopiedAssets = []string{"AGENTS.md", "CLAUDE.md", "Claude.md", "claude.md", "GROK.md", "config.toml", "pager.toml", "keybindings.toml", "lsp.json",
		"requirements.toml", "managed_config.toml", "managed_config.sig.json", "managed_identity.sig.json",
		"sandbox.toml", "sandbox_grants.toml", "trusted_folders.toml", "trusted-plugins", "trusted-hook-projects", "hooks-paths", "disabled-hooks"}
)

func nativeProjection(raw json.RawMessage) (map[string]json.RawMessage, string, Credential, error) {
	var envelope struct {
		GrokAuth map[string]json.RawMessage `json:"grok_auth"`
		Scope    string                     `json:"grok_scope"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, "", Credential{}, errors.New("invalid Grok auth envelope")
	}
	if len(envelope.GrokAuth) == 0 || envelope.Scope != OfficialScope {
		return nil, "", Credential{}, errors.New("Grok access projection missing native credential map")
	}
	var selected string
	var credential Credential
	for scope, raw := range envelope.GrokAuth {
		var fields map[string]json.RawMessage
		if json.Unmarshal(raw, &fields) != nil {
			return nil, "", credential, errors.New("invalid Grok credential")
		}
		if rt, ok := fields["refresh_token"]; ok && string(rt) != "null" && string(rt) != `""` {
			return nil, "", credential, errors.New("Grok runtime projection contains a refresh token")
		}
		if scope != envelope.Scope {
			var key string
			_ = json.Unmarshal(fields["key"], &key)
			if key != "" {
				return nil, "", credential, errors.New("Grok runtime contains an unselected credential")
			}
			continue
		}
		var c Credential
		if json.Unmarshal(raw, &c) != nil || c.AuthMode != "external" || c.Issuer != "https://auth.x.ai" || c.Key == "" || c.ExpiresAt.IsZero() {
			return nil, "", credential, errors.New("Grok runtime requires first-party external session credentials")
		}
		if strings.ContainsAny(c.Key, "\r\n\x00") || scope != OfficialScope || c.ClientID != OfficialClientID {
			return nil, "", credential, errors.New("invalid Grok session scope")
		}
		if selected != "" {
			return nil, "", credential, errors.New("ambiguous Grok subscription credential map")
		}
		selected, credential = scope, c
	}
	if selected == "" {
		return nil, "", credential, errors.New("selected Grok subscription credential missing")
	}
	return envelope.GrokAuth, selected, credential, nil
}

func NewRuntime(baseHome string, cfg *config.Config, client *orchestrator.Client, pool *accountpool.Context, lifetimeLeases ...*ipc.Lock) (*Runtime, error) {
	guard, err := sessionguard.LaunchAt(baseHome)
	if err != nil {
		return nil, err
	}
	defer guard.Release()
	// Existing native lifetime lease below remains shared with housekeeping.
	lease, err := ipc.TryAcquireSharedPath(filepath.Join(baseHome, ".cgx-sessions.lock"))
	if err != nil {
		return nil, err
	}
	owned := false
	defer func() {
		if !owned {
			_ = lease.Release()
		}
	}()
	if err := SweepPrivateDirectories(); err != nil {
		return nil, err
	}
	state, err := StateDir()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(state, "runtimes"), 0o700); err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(filepath.Join(state, "runtimes"), "session-")
	if err != nil {
		return nil, err
	}
	// Darwin's Unix socket address is smaller than Linux's. Long user homes
	// keep the same isolation using a protected compact temporary root.
	if len(filepath.Join(dir, "grok.sock")) >= 100 {
		_ = os.RemoveAll(dir)
		dir, err = os.MkdirTemp("/tmp", "cgx-runtime-")
		if err != nil {
			return nil, err
		}
	}
	r := &Runtime{Dir: dir, Home: filepath.Join(dir, "home"), BaseHome: baseHome, Client: client, Pool: pool, Socket: filepath.Join(dir, "auth.sock"), sessionLease: lease}
	protected, err := GuardPrivateDirectory(dir, append([]*ipc.Lock{lease}, lifetimeLeases...)...)
	if err != nil {
		return nil, err
	}
	r.privateDirectory = protected
	owned = true
	r.AuthPath = filepath.Join(r.Home, "auth.json")
	if err := os.MkdirAll(r.Home, 0o700); err != nil {
		r.Close()
		return nil, err
	}
	for _, name := range append(append([]string(nil), runtimeLinkedAssets...), runtimeBundleAssets...) {
		path := filepath.Join(baseHome, name)
		if _, err := os.Stat(path); os.IsNotExist(err) {
			if name != "sessions" {
				continue
			}
			if err := os.MkdirAll(path, 0o700); err != nil {
				r.Close()
				return nil, err
			}
		} else if err != nil {
			r.Close()
			return nil, err
		}
		if err := os.Symlink(path, filepath.Join(r.Home, name)); err != nil {
			r.Close()
			return nil, err
		}
	}
	for _, name := range runtimeCopiedAssets {
		if err := copyOptional(filepath.Join(baseHome, name), filepath.Join(r.Home, name)); err != nil {
			r.Close()
			return nil, err
		}
	}
	// Global hook roots must be real directories in Grok. Copy only hook definitions.
	if entries, err := os.ReadDir(filepath.Join(baseHome, "hooks")); err == nil {
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			if err := copyOptional(filepath.Join(baseHome, "hooks", entry.Name()), filepath.Join(r.Home, "hooks", entry.Name())); err != nil {
				r.Close()
				return nil, err
			}
		}
	} else if !os.IsNotExist(err) {
		r.Close()
		return nil, err
	}
	return r, nil
}

// Maintenance is scoped to the original native home, even though credentials
// themselves live in isolated homes. No remote or local removal precedes it.
func TryAcquireMaintenance(baseHome string) (*ipc.Lock, error) {
	return nativeStore.TryAcquireMaintenance(baseHome)
}

// AttachChild preserves the activity lease if the wrapper is killed while an
// owned native leader or TUI survives. Close only the parent's duplicate after
// Start; the child retains its copy until it exits.
func (r *Runtime) AttachChild(cmd *exec.Cmd) (func(), error) {
	lease, err := r.sessionLease.DuplicateForExec()
	if err != nil {
		return nil, err
	}
	cmd.ExtraFiles = append(cmd.ExtraFiles, lease.File())
	closePrivate, err := r.privateDirectory.Attach(cmd)
	if err != nil {
		_ = lease.Release()
		return nil, err
	}
	return func() { closePrivate(); _ = lease.Release() }, nil
}

func copyOptional(source, dest string) error { return nativeStore.CopyOptional(source, dest) }
func mergeMap(dst, src map[string]any)       { nativeengine.MergeMap(dst, src) }

func (r *Runtime) Apply(raw json.RawMessage, generation int64) error {
	store, _, credential, err := nativeProjection(raw)
	if err != nil {
		return err
	}
	if !credential.ExpiresAt.After(time.Now().Add(5 * time.Second)) {
		return errors.New("Grok subscription access token expired")
	}
	data, err := json.Marshal(store)
	if err != nil {
		return err
	}
	if err := AtomicWrite(r.AuthPath, data, 0o600); err != nil {
		return err
	}
	if generation > 0 {
		r.record(credential, generation)
	}
	return nil
}
func tokenDigest(token string) string { return nativeengine.TokenDigest(token) }
func (r *Runtime) record(credential Credential, generation int64) {
	if r.nativeAccountID == 0 {
		r.nativeAccountID, _ = r.Pool.Binding()
	}
	i := issuance{Generation: generation, Digest: tokenDigest(credential.Key), ExpiresAt: credential.ExpiresAt}
	next := []issuance{i}
	for _, old := range r.issued {
		if old.Digest != i.Digest && len(next) < 2 {
			next = append(next, old)
		}
	}
	r.issued = next
	raw, _ := json.Marshal(map[string]any{"account_id": r.nativeAccountID, "session_id": r.Pool.SessionID, "issued": r.issued})
	_ = AtomicWrite(filepath.Join(r.Dir, "issued.json"), raw, 0o600)
}
func (r *Runtime) retrieve(ctx context.Context, refresh bool) (*Projection, Credential, error) {
	body := map[string]any{"engine": "grok", "command": "retrieve"}
	observed := int64(0)
	if refresh {
		raw, err := os.ReadFile(r.AuthPath)
		if err != nil {
			return nil, Credential{}, errors.New("Grok native access cache unavailable")
		}
		var store map[string]Credential
		if json.Unmarshal(raw, &store) != nil {
			return nil, Credential{}, errors.New("Grok native cache invalid")
		}
		for _, c := range store {
			for _, issued := range r.issued {
				if issued.Digest == tokenDigest(c.Key) {
					observed = issued.Generation
				}
			}
		}
		if observed <= 0 {
			return nil, Credential{}, errors.New("Grok native credential generation unknown")
		}
		body["refresh_if_generation"] = observed
	}
	var projection Projection
	if err := r.Client.JSON(ctx, http.MethodPost, "/auth", body, &projection, 0); err != nil {
		return nil, Credential{}, err
	}
	credential, err := r.validateProjection(&projection)
	if err != nil {
		return nil, Credential{}, err
	}
	if refresh && projection.CanonicalGeneration <= observed {
		return nil, Credential{}, errors.New("Grok refresh returned no successor")
	}
	return &projection, credential, nil
}

// validateProjection applies the same account, generation and access-only
// credential checks to a lease projection and a later auth response.
func (r *Runtime) validateProjection(projection *Projection) (Credential, error) {
	account, _ := r.Pool.Binding()
	return r.validateFor(projection, account)
}

// validateFor checks a projection of account. The generation regression
// check applies within the lineage on disk only: another account's
// generations are independent (a live switch).
func (r *Runtime) validateFor(projection *Projection, account int64) (Credential, error) {
	if projection.AccountID != account || projection.VerificationState != "verified" || projection.CanonicalGeneration <= 0 {
		return Credential{}, errors.New("Grok auth response changed leased account or lacks verification")
	}
	_, _, credential, err := nativeProjection(projection.Auth)
	if err != nil {
		return Credential{}, err
	}
	if projection.AccessTokenDigest != "" && projection.AccessTokenDigest != tokenDigest(credential.Key) {
		return Credential{}, errors.New("Grok access-token digest mismatch")
	}
	if projection.AccessTokenDigest == "" {
		return Credential{}, errors.New("Grok access-token digest missing")
	}
	expires, err := time.Parse(time.RFC3339Nano, projection.ExpiresAt)
	if err != nil || !expires.Equal(credential.ExpiresAt) {
		return Credential{}, errors.New("Grok access-token expiry mismatch")
	}
	if len(r.issued) > 0 && (r.nativeAccountID == 0 || r.nativeAccountID == account) && projection.CanonicalGeneration < r.issued[0].Generation {
		return Credential{}, errors.New("Grok canonical generation regressed")
	}
	if !credential.ExpiresAt.After(time.Now().Add(5 * time.Second)) {
		return Credential{}, errors.New("Grok access token has no remaining lifetime")
	}
	return credential, nil
}

// Initialize is the sole wrapper-side native write after lease assignment.
// It runs before any native process can retain a bearer in memory.
func (r *Runtime) Initialize(ctx context.Context, leases ...*accountpool.LeaseResponse) error {
	if err := r.lock(ctx); err != nil {
		return err
	}
	defer r.mu.Unlock()
	// Current servers already ensured freshness while reserving the account.
	// Reuse that exact projection before native exec; older responses still
	// retrieve it. A complete but inconsistent response is refused.
	if len(leases) > 0 && leases[0] != nil {
		lease := leases[0]
		if lease.CanonicalGeneration > 0 && lease.AccessTokenDigest != "" && lease.AccessExpiresAt != "" {
			projection := &Projection{AccountID: lease.AccountID, Auth: lease.Auth, VerificationState: lease.VerificationState, CanonicalGeneration: lease.CanonicalGeneration, AccessTokenDigest: lease.AccessTokenDigest, ExpiresAt: lease.AccessExpiresAt}
			if _, err := r.validateProjection(projection); err != nil {
				return err
			}
			r.nativeAccountID = projection.AccountID
			return r.Apply(projection.Auth, projection.CanonicalGeneration)
		}
	}
	projection, _, err := r.retrieve(ctx, false)
	if err != nil {
		return err
	}
	r.nativeAccountID = projection.AccountID
	return r.Apply(projection.Auth, projection.CanonicalGeneration)
}

// Refresh renews server readiness without marking a fetched head as issued.
// The native auth provider owns subsequent native cache writes. A heartbeat
// must not disguise the generation of the bearer that a 401 actually rejected.
func (r *Runtime) Refresh(ctx context.Context) error {
	if err := r.lock(ctx); err != nil {
		return err
	}
	defer r.mu.Unlock()
	_, _, err := r.retrieve(ctx, false)
	return err
}

// sessionNotFoundRecheck is the production policy; tests substitute a fake clock.
var sessionNotFoundRecheck communicator.RecheckPolicy

// SessionNotFound reports the server's 404 "Account session not found", which a
// connection-mode lease answers while its provider attachment is redialing.
func SessionNotFound(err error) bool { return nativeengine.SessionNotFound(err) }

// RefreshConfirmed is Refresh for the session's readiness loop. A 404 is
// re-checked (communicator.NotFoundRechecks times, NotFoundRecheckSpacing apart)
// before it is returned, so FatalAuthError sees it only when it persisted. Any
// other answer, including 401 and 409, is returned at once; cancelling ctx ends
// the wait promptly. Each call is bounded by callTimeout.
func (r *Runtime) RefreshConfirmed(ctx context.Context, callTimeout time.Duration) error {
	return confirmRefresh(ctx, sessionNotFoundRecheck, func(c context.Context) error {
		callCtx, cancel := context.WithTimeout(c, callTimeout)
		defer cancel()
		return r.Refresh(callCtx)
	})
}

func confirmRefresh(ctx context.Context, policy communicator.RecheckPolicy, call func(context.Context) error) error {
	return nativeengine.ConfirmRefresh(ctx, policy, call)
}

func FatalAuthError(err error) bool { return nativeengine.FatalAuthError(err) }

func (r *Runtime) lock(ctx context.Context) error {
	for !r.mu.TryLock() {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
	if err := ctx.Err(); err != nil {
		r.mu.Unlock()
		return err
	}
	return nil
}

func (r *Runtime) StartAuthBroker(ctx context.Context) error {
	listener, err := net.Listen("unix", r.Socket)
	if err != nil {
		return err
	}
	if err := os.Chmod(r.Socket, 0o600); err != nil {
		listener.Close()
		return err
	}
	r.listener = listener
	mux := http.NewServeMux()
	mux.HandleFunc("/readiness", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		ctx, cancel := context.WithTimeout(req.Context(), 5500*time.Millisecond)
		defer cancel()
		err := r.Refresh(ctx)
		result := communicator.SyncResult{}
		if err != nil {
			result.Error = &communicator.SyncError{Message: err.Error()}
			var h *orchestrator.HTTPError
			if errors.As(err, &h) {
				result.Error.HTTP, _ = json.Marshal(h)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var in struct {
			Refresh bool `json:"refresh"`
		}
		if json.NewDecoder(io.LimitReader(req.Body, 4096)).Decode(&in) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		callCtx, cancel := context.WithTimeout(req.Context(), 5500*time.Millisecond)
		defer cancel()
		if err := r.lock(callCtx); err != nil {
			http.Error(w, "Grok authentication pending", http.StatusServiceUnavailable)
			return
		}
		defer r.mu.Unlock()
		if account, _ := r.Pool.Binding(); r.liveSwitch && account != r.nativeAccountID {
			// A committed switch whose projection is not on disk yet: the
			// switch write replaces the whole credential, profile included.
			http.Error(w, "Grok authentication pending", http.StatusServiceUnavailable)
			return
		}
		projection, credential, err := r.retrieve(callCtx, in.Refresh)
		if err != nil {
			http.Error(w, "Grok subscription authentication unavailable", http.StatusServiceUnavailable)
			return
		}
		r.record(credential, projection.CanonicalGeneration)
		seconds := int64(time.Until(credential.ExpiresAt).Seconds())
		if seconds <= 5 {
			http.Error(w, "Grok token lifetime too short", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": credential.Key, "expires_in": seconds, "issuer": "https://auth.x.ai"})
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: time.Second, ReadTimeout: 6 * time.Second, WriteTimeout: 6 * time.Second}
	r.server = server
	go func() { _ = server.Serve(listener) }()
	go func() { <-ctx.Done(); _ = server.Close() }()
	return nil
}

// RunAuthAccessor is intentionally separate from persona dispatch: native holds
// its auth-file lock during this call. No lifecycle, lease, or native file write.
func RunAuthAccessor(ctx context.Context, stdout, stderr io.Writer) int {
	socket := os.Getenv(AuthSocketEnv)
	if socket == "" {
		fmt.Fprintln(stderr, "Grok auth broker missing")
		return 1
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var dialer net.Dialer
		return dialer.DialContext(ctx, "unix", socket)
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}
	body, _ := json.Marshal(map[string]bool{"refresh": os.Getenv("GROK_AUTH_EXPIRED") == "1"})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://grok-auth/token", bytes.NewReader(body))
	if err != nil {
		return 1
	}
	resp, err := client.Do(req)
	if err != nil {
		fmt.Fprintln(stderr, "Grok subscription auth broker unavailable")
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		fmt.Fprintln(stderr, "Grok subscription authentication pending or requires login")
		return 1
	}
	raw, err := httpguard.ReadLimit(resp.Body, 1<<20)
	if err != nil {
		return 1
	}
	var out struct {
		AccessToken  string          `json:"access_token"`
		ExpiresIn    int64           `json:"expires_in"`
		Issuer       string          `json:"issuer"`
		RefreshToken json.RawMessage `json:"refresh_token"`
	}
	if json.Unmarshal(raw, &out) != nil || out.AccessToken == "" || out.ExpiresIn <= 5 || out.Issuer != "https://auth.x.ai" || len(out.RefreshToken) > 0 {
		fmt.Fprintln(stderr, "Grok subscription auth broker returned invalid credentials")
		return 1
	}
	if _, err := stdout.Write(raw); err != nil {
		return 1
	}
	return 0
}

func shellQuote(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'" }
func (r *Runtime) Configure(executable string, cfg *config.Config, portal bool, launchArgs ...[]string) error {
	raw, err := os.ReadFile(filepath.Join(r.Home, "config.toml"))
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	m := map[string]any{}
	if len(raw) > 0 {
		tree, err := toml.LoadBytes(raw)
		if err != nil {
			return err
		}
		m = tree.ToMap()
	}
	// GROK_CONFIG is a soft, native-filtered layer, not authored disk config.
	// In particular, copying even an allowlisted feature to disk can change a
	// gate which native intentionally evaluates without environmental overlays.
	overlay := r.processOverlay()
	// The native alias merges auth into grok_com_config. Remove either custom
	// IdP before pinning the one canonical subscription scope.
	delete(m, "auth")
	gcc, _ := m["grok_com_config"].(map[string]any)
	delete(gcc, "oidc")
	delete(gcc, "oauth2")
	managed := map[string]any{
		"grok_com_config": map[string]any{"auth_provider_command": shellQuote(executable) + " grok-auth", "disable_api_key_auth": true, "preferred_method": "oidc", "oauth2": map[string]any{"issuer": "https://auth.x.ai", "client_id": OfficialClientID}},
		// Native vendor discovery can import another engine's fleet headers or
		// stale local endpoints. Keep explicit Grok/project MCP definitions and
		// all other compatibility surfaces, but disable these implicit imports.
		"compat": map[string]any{"claude": map[string]any{"mcps": false}, "cursor": map[string]any{"mcps": false}},
	}
	if portal {
		if servers, ok := m["mcp_servers"].(map[string]any); ok {
			delete(servers, "cxx-agent")
		}
		managed["mcp_servers"] = map[string]any{"cxx-agent": map[string]any{"command": executable, "args": []string{"agent", "mcp", "--auto"}}}
	}
	mergeMap(m, managed)
	modelOverride := cfg.EngineOptions.ModelOverride
	if cfg.EngineOptions.GrokModelOverride != nil {
		modelOverride = cfg.EngineOptions.GrokModelOverride
	}
	effortOverride := cfg.EngineOptions.ReasoningEffortOverride
	if cfg.EngineOptions.GrokReasoningEffortOverride != nil {
		effortOverride = cfg.EngineOptions.GrokReasoningEffortOverride
	}
	if modelOverride != nil {
		mergeMap(m, map[string]any{"models": map[string]any{"default": *modelOverride}})
		mergeMap(overlay, map[string]any{"models": map[string]any{"default": *modelOverride}})
	}
	if effortOverride != nil {
		mergeMap(m, map[string]any{"models": map[string]any{"default_reasoning_effort": *effortOverride}})
		mergeMap(overlay, map[string]any{"models": map[string]any{"default_reasoning_effort": *effortOverride}})
	}
	// Model-keyed context windows must follow the selected model's upgrade in
	// this private runtime, without migrating the original user configuration.
	if policy := cfg.EngineOptions.ModelPolicy; policy != nil && policy.LatestOnly {
		models, _ := m["models"].(map[string]any)
		selected, _ := models["default"].(string)
		if models, ok := overlay["models"].(map[string]any); ok {
			if value, ok := models["default"].(string); ok {
				selected = value
			}
		}
		if len(launchArgs) > 0 {
			if explicit := nativeargs.Value("grok", launchArgs[0], "--model"); explicit != "" {
				selected = explicit
			}
		}
		if next := policy.Replacements[selected]; next != "" && next != selected {
			if entries, ok := m["model"].(map[string]any); ok {
				if previous, ok := entries[selected].(map[string]any); ok {
					if window, ok := previous["context_window"]; ok {
						target, _ := entries[next].(map[string]any)
						if target == nil {
							target = map[string]any{}
							entries[next] = target
						}
						target["context_window"] = window
					}
				}
			}
		}
	}
	effective, err := json.Marshal(overlay)
	if err != nil {
		return err
	}
	r.overlay = string(effective)
	tree, err := toml.TreeFromMap(m)
	if err != nil {
		return err
	}
	data, err := tree.ToTomlString()
	if err != nil {
		return err
	}
	if err := AtomicWrite(filepath.Join(r.Home, "config.toml"), []byte(data), 0o600); err != nil {
		return err
	}
	var args []string
	if len(launchArgs) > 0 {
		args = launchArgs[0]
	}
	if r.sandboxProfileSelected(m, args) {
		r.materializeBundles()
	}
	if portal {
		return r.installLifecycleHooks(executable)
	}
	return nil
}

func receiverHooks(executable string) map[string]any {
	watchdog := func() []any {
		return []any{map[string]any{"hooks": []any{map[string]any{"type": "command", "command": shellQuote(executable) + " agent watchdog-event", "timeout": 5}}}}
	}
	return map[string]any{"SessionStart": []any{map[string]any{"hooks": []any{map[string]any{"type": "command", "command": shellQuote(executable) + " agent native-session"}}}},
		"StopFailure": watchdog(), "StopCancelled": watchdog(), "SessionEnd": watchdog()}
}

// installLifecycleHooks merges fleet hooks into the private organization snapshot.
// Keep its contents on a parse error and use the native user hook location.
func (r *Runtime) installLifecycleHooks(executable string) error {
	hooks := receiverHooks(executable)
	path := filepath.Join(r.Home, "managed_config.toml")
	merged, err := mergeManagedHooks(path, hooks)
	if err == nil {
		return AtomicWrite(path, merged, 0o600)
	}
	r.Warnings = append(r.Warnings, "Grok managed_config.toml is unreadable ("+err.Error()+"); using the personal hooks directory for fleet session hooks; native hook policy applies")
	body, _ := json.Marshal(map[string]any{"hooks": hooks})
	return AtomicWrite(filepath.Join(r.Home, "hooks", "cxx-receiver.json"), body, 0o600)
}

func mergeManagedHooks(path string, hooks map[string]any) ([]byte, error) {
	m := map[string]any{}
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return nil, errors.New("unavailable")
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		tree, err := toml.LoadBytes(raw)
		if err != nil {
			return nil, errors.New("invalid TOML")
		}
		m = tree.ToMap()
	}
	existing, _ := m["hooks"].(map[string]any)
	if existing == nil {
		if _, ok := m["hooks"]; ok {
			return nil, errors.New("hooks is not a table")
		}
		existing = map[string]any{}
	}
	for event, groups := range hooks {
		current, ok := existing[event].([]any)
		if !ok && existing[event] != nil {
			return nil, errors.New("hooks." + event + " is not an array")
		}
		existing[event] = append(current, groups.([]any)...)
	}
	m["hooks"] = existing
	tree, err := toml.TreeFromMap(m)
	if err != nil {
		return nil, errors.New("not representable")
	}
	data, err := tree.ToTomlString()
	if err != nil {
		return nil, errors.New("not representable")
	}
	return []byte(data), nil
}

// sandboxProfileSelected reports whether any native source may select a
// sandbox profile other than off. Unknown or non-string values count as
// selected: copying a bundle cache is always safe, linking one is not.
func (r *Runtime) sandboxProfileSelected(m map[string]any, args []string) bool {
	values := []any{os.Getenv("GROK_SANDBOX"), os.Getenv("GROK_SANDBOX_PROFILE"), nativeargs.Value("grok", args, "--sandbox"), sandboxProfile(m)}
	for _, path := range []string{filepath.Join(r.Home, "requirements.toml"), filepath.Join(r.Home, "managed_config.toml"), "/etc/grok/requirements.toml", "/etc/grok/managed_config.toml"} {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if tree, err := toml.LoadBytes(raw); err == nil {
			values = append(values, sandboxProfile(tree.ToMap()))
		}
	}
	for _, value := range values {
		if value == nil {
			continue
		}
		if text, ok := value.(string); ok {
			if profile := strings.ToLower(strings.TrimSpace(text)); profile == "" || profile == "off" {
				continue
			}
		}
		return true
	}
	return false
}

func sandboxProfile(m map[string]any) any {
	table, _ := m["sandbox"].(map[string]any)
	return table["profile"]
}

// materializeBundles replaces linked built-in bundle caches with private
// copies; Grok 1.0.70 refuses to start any write-denying sandbox profile on a
// linked cache. A failed copy leaves the cache absent, which native treats as
// "no downloaded built-ins", rather than refusing the launch.
func (r *Runtime) materializeBundles() {
	for _, name := range runtimeBundleAssets {
		dest := filepath.Join(r.Home, name)
		if info, err := os.Lstat(dest); err != nil || info.Mode()&os.ModeSymlink == 0 {
			continue
		}
		if err := os.Remove(dest); err != nil {
			r.Warnings = append(r.Warnings, "Grok "+name+" cache stays linked; a sandbox profile may refuse to start")
			continue
		}
		if err := copyTree(filepath.Join(r.BaseHome, name), dest); err != nil {
			_ = os.RemoveAll(dest)
			r.Warnings = append(r.Warnings, "Grok "+name+" cache unavailable under the sandbox profile: "+err.Error())
		}
	}
}

const (
	copyTreeMaxBytes   = 512 << 20
	copyTreeMaxEntries = 50000
)

// copyTree copies regular files and directories, preserving permission bits
// (bundled skills ship executable scripts). Links inside the tree are skipped.
func copyTree(source, dest string) error {
	root, err := filepath.EvalSymlinks(source)
	if err != nil {
		return err
	}
	var total int64
	entries := 0
	return filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entries++; entries > copyTreeMaxEntries {
			return errors.New("too many entries")
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dest, rel)
		info, err := entry.Info()
		if err != nil {
			return err
		}
		switch {
		case entry.IsDir():
			return os.MkdirAll(target, info.Mode().Perm()|0o700)
		case !info.Mode().IsRegular():
			return nil
		}
		if total += info.Size(); total > copyTreeMaxBytes {
			return errors.New("exceeds size limit")
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm()|0o600)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			out.Close()
			return err
		}
		return out.Close()
	})
}

func (r *Runtime) Environment(env []string) []string {
	out := make([]string, 0, len(env))
	for _, item := range env {
		key, _, _ := strings.Cut(item, "=")
		switch key {
		case "GROK_AUTH", "XAI_API_KEY", "GROK_API_KEY", "GROK_AUTH_PROVIDER_COMMAND", "GROK_AUTH_PATH", "GROK_HOME", "GROK_CONFIG", "GROK_CONFIG_PATH", "GROK_AUTH_EXPIRED", "CXX_GROK_SOCKET":
			continue
		}
		if strings.HasPrefix(key, "GROK_OIDC_") || strings.HasPrefix(key, "GROK_OAUTH2_") {
			continue
		}
		out = append(out, item)
	}
	out = SetEnv(out, "GROK_HOME", r.Home)
	// Planned reboot checkpoints need the durable transcript/config root, never
	// this launch's disposable auth projection directory.
	out = SetEnv(out, "CXX_GROK_BASE_HOME", r.BaseHome)
	out = SetEnv(out, "GROK_AUTH_PATH", r.AuthPath)
	out = SetEnv(out, AuthSocketEnv, r.Socket)
	if r.overlay != "" {
		out = SetEnv(out, "GROK_CONFIG", r.overlay)
	}
	out = SetEnv(out, "GROK_DISABLE_API_KEY_AUTH", "1")
	// Compatibility environment cells outrank config and remote defaults.
	// Pin them for the private leader as well as every native child.
	out = SetEnv(out, "GROK_CLAUDE_MCPS_ENABLED", "false")
	out = SetEnv(out, "GROK_CURSOR_MCPS_ENABLED", "false")
	return NativeEnv(out)
}
func (r *Runtime) Close() error {
	if r.server != nil {
		_ = r.server.Close()
	}
	if r.listener != nil {
		_ = r.listener.Close()
	}
	if r.Dir != "" {
		err := r.privateDirectory.Close()
		if r.sessionLease != nil {
			err = errors.Join(err, r.sessionLease.Release())
			r.sessionLease = nil
		}
		return err
	}
	return nil
}
