// Package accountpool binds auth synchronization to one provider account.
// The binding contains identifiers only; credentials remain in native files.
package accountpool

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaemulation"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

type Client interface {
	JSON(context.Context, string, string, any, any, int) error
}
type Context struct {
	baseURL   string
	mu        sync.Mutex
	Engine    string
	ScopeID   string
	path      string
	AccountID int64
	SessionID string
	Capable   bool
	// AccountLabel, BindingGeneration and PendingSwitch follow the scope's
	// live binding (Claude live account switching). All guarded by mu.
	AccountLabel      string
	BindingGeneration int64
	PendingSwitch     *SwitchDirective
	// PoolSize is the engine's account count from the last verified answer
	// (0: unknown or a single account). Display only: the statusline names
	// the bound account when it is above one. poolKnown records that this
	// process observed it; until then a save keeps the binding file's hint,
	// which a sibling process may have refreshed since Load.
	PoolSize  int
	poolKnown bool
	wake      chan struct{}
	onAdopt   func(Adoption)
	// dropped is the last directive whose commit the server refused for
	// good; an unchanged repeat is not armed again for SwitchDropHold.
	dropped *droppedSwitch
	// Pause, switch, resume (pause.go). gateDir is this launch's hook gate;
	// pause is the server's current command with its local deadline;
	// pauseCapable is what the server last said about this lease.
	gateDir       string
	pause         *PauseCommand
	pauseDeadline time.Time
	pauseChanged  chan struct{}
	pauseCapable  *bool
	// diskAccount is the binding file's account as this process last read or
	// wrote it. A process without a lease compares it before every save, so a
	// stale in-memory binding never overwrites one a live session moved
	// (2026-11-29: a lease-less writer put #1 back over a committed #9).
	diskAccount int64
	// localID names a launch that runs without a provider lease: its session
	// marker and hook gate, so a forced boundary can hold it too, and the
	// lease it may join later (Join).
	localID string
	// pendingSince is when this process first saw the pending directive;
	// pendingAtLaunch: it came with the lease, before the native child ran.
	pendingSince    time.Time
	pendingAtLaunch bool
	// adoptedUnsupported: the server has no /auth/sessions/adopted route.
	adoptedUnsupported bool
	// SwitchModes is what this launch can do when the server moves its scope
	// to another account ("live", "restart"); empty: switch at the next launch
	// only, which is every engine without a switch adapter. Set before Start
	// and never changed afterwards. It is a capability, not a claim: the lease
	// states modes (`switch_modes`) only once a supervisor that executes them
	// runs (ArmSwitch, cxx 0.9.222).
	SwitchModes []string
	// armedModes is what the running switch supervisor executes (ArmSwitch);
	// statedModes is what the server last accepted for this lease. A
	// heartbeat restates the armed modes while the two differ. Guarded by mu.
	armedModes  []string
	statedModes []string
	// armSettled: this launch decided what its lease states (ArmSwitch ran,
	// or SettleArming found nothing to arm). Before that a capable launch
	// acquires with `switch_modes_pending: true` (cxx 0.9.223). Guarded by mu.
	armSettled bool
	// modesPending: the server holds this lease's modes as pending (it
	// advertised modes_restate when it took switch_modes_pending), so even an
	// empty statement must be sent. modesRestate: the server has POST
	// /auth/sessions/modes (`modes_restate: true` on acquire, heartbeat or
	// commit answers). Guarded by mu.
	modesPending bool
	modesRestate bool
	// restateMu serializes restatements of the lease's modes.
	restateMu sync.Mutex
	// Model access (model.go, Claude only, cxx 1.1.10). launchModel is the
	// model the launch selected (every acquire names it); reportedModel the
	// one the last successful heartbeat named; modelAccess the server's last
	// `model_access` and modelAccessAccount the bound account of that answer.
	// Guarded by mu.
	launchModel        string
	reportedModel      string
	modelAccess        *ModelAccess
	modelAccessAccount int64
}

// binding is the scope's binding file. account_label and pool_size are
// display hints for the statusline; only account_id carries authority.
type binding struct {
	AccountID    int64  `json:"account_id"`
	AccountLabel string `json:"account_label,omitempty"`
	PoolSize     int    `json:"pool_size,omitempty"`
}

// leaseHeartbeatEvery renews a launch's account lease (server TTL 5 minutes).
var leaseHeartbeatEvery = 90 * time.Second

// A lost provider attachment is redialed every redialEvery; every
// redialsPerHeartbeat refusals in a row a heartbeat checks the lease itself.
var redialEvery = time.Second

const redialsPerHeartbeat = 30

func Load(engine, authPath, baseURL string) *Context {
	directory := filepath.Clean(filepath.Dir(authPath))
	if real, err := filepath.EvalSymlinks(directory); err == nil {
		directory = real
	}
	scope := sha256.Sum256([]byte(directory))
	server := sha256.Sum256([]byte(baseURL))
	c := &Context{baseURL: baseURL, Engine: engine, ScopeID: hex.EncodeToString(scope[:]), path: filepath.Join(filepath.Dir(authPath), ".cxx-account-"+hex.EncodeToString(server[:8])+".json")}
	if raw, err := os.ReadFile(c.path); err == nil {
		var b binding
		if json.Unmarshal(raw, &b) == nil {
			c.AccountID, c.AccountLabel, c.PoolSize = b.AccountID, b.AccountLabel, b.PoolSize
			c.diskAccount = b.AccountID
		}
	}
	return c
}

// readBindingFile reads the scope's binding file.
func (c *Context) readBindingFile() (binding, bool) {
	raw, err := os.ReadFile(c.path)
	if err != nil {
		return binding{}, false
	}
	var b binding
	if json.Unmarshal(raw, &b) != nil {
		return binding{}, false
	}
	return b, true
}

// refreshLocked lets a process without a lease follow the binding file: a
// live session of the scope may have moved it since this process loaded it,
// and every request this process sends names the binding.
func (c *Context) refreshLocked() {
	if c.SessionID != "" || c.path == "" {
		return
	}
	b, ok := c.readBindingFile()
	if !ok || b.AccountID == c.diskAccount {
		return
	}
	c.AccountID, c.AccountLabel, c.diskAccount = b.AccountID, b.AccountLabel, b.AccountID
	if b.PoolSize > 0 {
		c.PoolSize = b.PoolSize
	}
}

func (c *Context) Inject(path string, in any) any {
	if c == nil || (path != "/auth" && path != "/sync/bootstrap" && path != "/claude/usage/report" && path != "/claude/banked-resets/report") {
		return in
	}
	original, ok := in.(map[string]any)
	if !ok {
		return in
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refreshLocked()
	copied := make(map[string]any, len(original)+2)
	for k, v := range original {
		copied[k] = v
	}
	if c.AccountID > 0 {
		copied["account_id"] = c.AccountID
	}
	if c.SessionID != "" {
		copied["session_id"] = c.SessionID
	}
	return copied
}

// Observe accepts metadata only from a successful, verified auth response.
func (c *Context) Observe(path string, raw []byte) {
	if c == nil || (path != "/auth" && path != "/sync/bootstrap") {
		return
	}
	var doc map[string]json.RawMessage
	if json.Unmarshal(raw, &doc) != nil {
		return
	}
	if nested, ok := doc["data"]; ok {
		_ = json.Unmarshal(nested, &doc)
	}
	if path == "/sync/bootstrap" {
		_ = json.Unmarshal(doc["auth"], &doc)
	}
	var id int64
	var state string
	var capable bool
	_ = json.Unmarshal(doc["account_id"], &id)
	_ = json.Unmarshal(doc["verification_state"], &state)
	_ = json.Unmarshal(doc["account_pool"], &capable)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refreshLocked()
	c.Capable = c.Capable || capable
	if c.SessionID != "" {
		var fields bindingFields
		_ = json.Unmarshal(doc["binding_generation"], &fields.BindingGeneration)
		fields.AccountSwitch = doc["account_switch"]
		fields.AccountID = id
		c.observeBindingLocked(fields, false)
	}
	if id <= 0 || state != "verified" || (c.SessionID != "" && c.AccountID != id) {
		return
	}
	// Live sessions of this scope own the binding; only a committed switch
	// (ApplySwitch or a fenced adoption) moves it. A process without a lease
	// must not rebind them from whatever account the server answered for.
	if c.SessionID == "" && c.AccountID > 0 && id != c.AccountID && c.othersLive() {
		return
	}
	if id != c.AccountID {
		c.AccountLabel = ""
	}
	c.AccountID = id
	c.observePoolLocked(doc["quota_pool"])
	_ = c.saveLocked()
	c.cacheWeeklyLocked(doc)
}

// observePoolLocked records the pool size and the bound account's label from
// an answer's quota_pool, which the server sends only for more than one
// account; its absence means a single account (or no pool details).
func (c *Context) observePoolLocked(raw json.RawMessage) {
	var pool struct {
		Accounts []struct {
			ID    int64  `json:"id"`
			Label string `json:"label"`
		} `json:"accounts"`
	}
	c.poolKnown = true
	if len(raw) == 0 || json.Unmarshal(raw, &pool) != nil {
		c.PoolSize = 0
		return
	}
	c.PoolSize = len(pool.Accounts)
	for _, a := range pool.Accounts {
		if a.ID == c.AccountID && a.Label != "" {
			c.AccountLabel = a.Label
		}
	}
}

// notePoolLocked records that a switch or adoption proved a pool of at
// least two accounts.
func (c *Context) notePoolLocked() {
	if c.PoolSize < 2 {
		c.PoolSize, c.poolKnown = 2, true
	}
}

func (c *Context) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(c.path), 0o700); err != nil {
		return err
	}
	// Compare and swap for a process without a lease: when the file changed
	// since this process read it, the newer binding wins and is adopted.
	if c.SessionID == "" {
		if b, ok := c.readBindingFile(); ok && b.AccountID != c.diskAccount && b.AccountID != c.AccountID {
			c.AccountID, c.AccountLabel, c.diskAccount = b.AccountID, b.AccountLabel, b.AccountID
			return nil
		}
	}
	if !c.poolKnown {
		if raw, err := os.ReadFile(c.path); err == nil {
			var b binding
			if json.Unmarshal(raw, &b) == nil {
				c.PoolSize = b.PoolSize
			}
		}
	}
	raw, err := json.Marshal(binding{AccountID: c.AccountID, AccountLabel: c.AccountLabel, PoolSize: c.PoolSize})
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(c.path), ".account-binding-*")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if err = f.Chmod(0o600); err == nil {
		_, err = f.Write(raw)
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := os.Rename(name, c.path); err != nil {
		return err
	}
	c.diskAccount = c.AccountID
	return nil
}

type LeaseResponse struct {
	QuotaAdvice         *quotaadvice.Comparison  `json:"quota_advice,omitempty"`
	Usage               json.RawMessage          `json:"usage,omitempty"`
	KimiUsage           json.RawMessage          `json:"kimi_usage,omitempty"`
	QuotaSnapshot       *quotaemulation.Snapshot `json:"quota_snapshot,omitempty"`
	QuotaUnlimited      *bool                    `json:"quota_unlimited"`
	AccountID           int64                    `json:"account_id"`
	AccountLabel        string                   `json:"account_label"`
	SessionID           string                   `json:"session_id"`
	Auth                json.RawMessage          `json:"auth"`
	CanonicalDigest     string                   `json:"canonical_digest"`
	VerificationState   string                   `json:"verification_state"`
	CanonicalGeneration int64                    `json:"canonical_generation"`
	AccessTokenDigest   string                   `json:"access_token_digest"`
	AccessExpiresAt     string                   `json:"access_expires_at"`
	QuotaHardFail       *bool                    `json:"quota_hard_fail"`
	QuotaLimitPercent   *int                     `json:"quota_limit_percent"`
	QuotaWeekPartition  *int                     `json:"quota_week_partition"`
	// Live account switching (Claude). Absent on older servers.
	BindingGeneration    *int64          `json:"binding_generation"`
	AccountSwitch        json.RawMessage `json:"account_switch"`
	PreviousAccountID    int64           `json:"previous_account_id"`
	CanonicalLastRefresh string          `json:"canonical_last_refresh"`
	// ModesRestate: the server has POST /auth/sessions/modes and took
	// `switch_modes_pending` (server 2026-11-29). Absent on older servers.
	ModesRestate bool `json:"modes_restate"`
	// ModelAccess: whether the scope's account serves the lease's model
	// (Claude Mythos needs a CVP-verified account). Absent on older servers.
	ModelAccess *ModelAccess `json:"model_access,omitempty"`
}

// LaunchAdvice belongs to the account actually leased. Unlimited accounts
// bypass provider recommendations even when relayed with older settings.
func (l *LeaseResponse) LaunchAdvice() *quotaadvice.Comparison {
	if l.QuotaUnlimited != nil && *l.QuotaUnlimited {
		return nil
	}
	return l.QuotaAdvice
}

// addSwitchModes adds the modes this launch's running supervisor executes
// (`switch_modes`) to an acquire body (also the heartbeat's re-reservation of
// a reaped lease and a restatement) and returns them. A launch whose
// supervisor does not run yet states none: the server must never accept a
// directive for a lease nobody executes (2026-11-29, Kimi without the portal
// advertised restart and then cleared its adapter's modes).
//
// A capable launch (SwitchModes) whose arming is not settled yet says
// `switch_modes_pending: true` instead (cxx 0.9.223): it will state its
// modes with POST /auth/sessions/modes once its supervisor runs, so its join
// does not hold its siblings' switch back for the server's 5-minute arming
// window. An older server ignores the key. pending reports that it was sent.
func (c *Context) addSwitchModes(body map[string]any) (modes []string, pending bool) {
	if c == nil {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.armedModes) == 0 {
		if len(c.SwitchModes) > 0 && !c.armSettled {
			body["switch_modes_pending"] = true
			return nil, true
		}
		return nil, false
	}
	modes = append([]string(nil), c.armedModes...)
	body["switch_modes"] = modes
	return modes, false
}

// noteStatedModes records the modes the server accepted for this lease;
// pending: it holds them as pending (it took switch_modes_pending).
func (c *Context) noteStatedModes(modes []string, pending bool) {
	c.mu.Lock()
	c.statedModes = append([]string(nil), modes...)
	c.modesPending = pending
	c.mu.Unlock()
}

// noteModesRestate records that the server has POST /auth/sessions/modes.
func (c *Context) noteModesRestate(advertised bool) {
	if advertised {
		c.mu.Lock()
		c.modesRestate = true
		c.mu.Unlock()
	}
}

// ArmSwitch states modes with this launch's lease. Call it once the switch
// supervisor that executes them runs (StartArmedSupervisor), never before:
// until then the lease claims nothing and the server keeps the launch-time
// choice. A failed statement is repeated by every heartbeat. Empty modes
// withdraw the claim.
func (c *Context) ArmSwitch(ctx context.Context, client Client, modes []string) error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	c.armedModes = append([]string(nil), modes...)
	c.armSettled = true
	c.mu.Unlock()
	return c.restateModes(ctx, client)
}

// SettleArming ends the arming of a launch that will state no modes after
// all (no supervisor started, or what it needs never came up). A lease the
// server holds as pending is told at once that it cannot switch, instead of
// counting as arming for the rest of the server's 5-minute window.
func (c *Context) SettleArming(ctx context.Context, client Client) error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	if c.armSettled {
		c.mu.Unlock()
		return nil
	}
	c.armSettled = true
	c.mu.Unlock()
	return c.restateModes(ctx, client)
}

// ArmedModes is what the lease is meant to state (the running supervisor's
// modes); StatedModes what the server last accepted.
func (c *Context) ArmedModes() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.armedModes...)
}

func (c *Context) StatedModes() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.statedModes...)
}

func sameModes(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// restateModes records the armed modes with the server. A server that
// advertised modes_restate (2026-11-29) gets POST /auth/sessions/modes
// `{engine, session_id, switch_modes}`, which replaces this lease's modes
// and nothing else (absent: cannot switch). An older server gets this
// lease's acquire again with the same session id and account: it keeps the
// lease row (account, binding generation, pause state, ownership) and
// overwrites `switch_modes` (absent clears it); as a full acquire it also
// bumps the account's last selection and, for Grok and Kimi, releases the
// lease when its projection refresh fails (a heartbeat then re-reserves
// it). The returned credentials are discarded: the native side owns its file.
func (c *Context) restateModes(ctx context.Context, client Client) error {
	c.restateMu.Lock()
	defer c.restateMu.Unlock()
	c.mu.Lock()
	id, account := c.SessionID, c.AccountID
	same := sameModes(c.armedModes, c.statedModes)
	pending, route := c.modesPending, c.modesRestate
	armed := append([]string(nil), c.armedModes...)
	c.mu.Unlock()
	if id == "" || (same && !pending) {
		// Without a lease the next acquire states the armed modes.
		return nil
	}
	if route {
		err := c.postModes(ctx, client, id, armed)
		if err == nil || !adoptedRouteMissing(err) {
			return err
		}
		// The route is gone (a server rolled back): the repeat acquire.
		c.mu.Lock()
		c.modesRestate, c.modesPending = false, false
		c.mu.Unlock()
		if same {
			return nil
		}
	} else if same {
		// Only a server with the route holds modes as pending.
		c.noteStatedModes(armed, false)
		return nil
	}
	body := map[string]any{"engine": c.Engine, "scope_id": c.ScopeID, "session_id": id, "account_id": account}
	modes, _ := c.addSwitchModes(body)
	// The repeat acquire overwrites the lease row: it names the model the
	// session runs on now, or the server would lose it.
	model := c.addCurrentModel(body)
	if communicator.StateRequired(c.baseURL) {
		body["ownership_mode"] = "connection"
	}
	callCtx, stop := context.WithTimeout(ctx, 15*time.Second)
	defer stop()
	var lease LeaseResponse
	if err := client.JSON(callCtx, http.MethodPost, "/auth/sessions", body, &lease, 0); err != nil {
		// A refused repeat acquire may have released the lease (the route
		// does when the Grok or Kimi projection refresh fails). A heartbeat
		// now finds that out and re-reserves the same session at once,
		// instead of the readiness loop meeting a lasting 404 first.
		var status interface{ HTTPStatus() int }
		if errors.As(err, &status) {
			_ = c.heartbeat(ctx, client, false)
		}
		return fmt.Errorf("state switch modes: %w", err)
	}
	if lease.SessionID != id {
		return errors.New("state switch modes: the server answered for another session")
	}
	c.noteStatedModes(modes, false)
	c.noteModesRestate(lease.ModesRestate)
	if model != "" {
		c.mu.Lock()
		c.reportedModel = model
		c.mu.Unlock()
	}
	return nil
}

// postModes is POST /auth/sessions/modes for this lease. It is side-effect
// free on the server: no acquire, no last-selection bump, no Grok or Kimi
// projection refresh. A lease the server no longer has (404 for the
// session) is re-reserved by a heartbeat, whose acquire states the modes.
func (c *Context) postModes(ctx context.Context, client Client, id string, modes []string) error {
	body := map[string]any{"engine": c.Engine, "session_id": id}
	if len(modes) > 0 {
		body["switch_modes"] = modes
	}
	callCtx, stop := context.WithTimeout(ctx, 15*time.Second)
	defer stop()
	var out struct {
		SessionID   string   `json:"session_id"`
		SwitchModes []string `json:"switch_modes"`
	}
	if err := client.JSON(callCtx, http.MethodPost, "/auth/sessions/modes", body, &out, 0); err != nil {
		var status interface{ HTTPStatus() int }
		if errors.As(err, &status) && status.HTTPStatus() == http.StatusNotFound && !adoptedRouteMissing(err) {
			_ = c.heartbeat(ctx, client, false)
		}
		return fmt.Errorf("state switch modes: %w", err)
	}
	if out.SessionID != "" && out.SessionID != id {
		return errors.New("state switch modes: the server answered for another session")
	}
	c.noteStatedModes(modes, false)
	return nil
}

// acquireLease retries only transient gateway failures. Reusing the original
// session ID makes a retry safe even if the server committed before disconnecting.
func acquireLease(ctx context.Context, client Client, body map[string]any, lease *LeaseResponse) error {
	for attempt := 0; ; attempt++ {
		err := client.JSON(ctx, http.MethodPost, "/auth/sessions", body, lease, 1)
		var status interface{ HTTPStatus() int }
		if err == nil || attempt >= 4 || !errors.As(err, &status) ||
			(status.HTTPStatus() != 502 && status.HTTPStatus() != 503 && status.HTTPStatus() != 504) {
			return err
		}
		timer := time.NewTimer(time.Second * time.Duration(1<<attempt))
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

// Start reserves a choice before writing the native auth file. A local CAS
// failure aborts the launch instead of overwriting a login made during the call.
func (c *Context) Start(ctx context.Context, client Client, localActive bool, apply func(json.RawMessage, string, bool) (bool, error)) (func(), *LeaseResponse, error) {
	return c.StartWithCredentialCheck(ctx, client, localActive, apply, nil)
}

// StartWithCredentialCheck lets a launch join a live scope whose binding hint
// is stale. confirm must prove that the verified lease already matches the
// current native credentials, without replacing them. Other engines use Start.
//
// With confirm (Claude) a launch is never refused because the lease names
// another account than the local binding while native sessions run (cxx
// 0.9.222). The server's binding is authoritative: the launch records it,
// leaves the credentials file to the running sessions and sets an urgent
// repair, which the switch supervisor writes within seconds, mid-turn: every
// session takes the file at its next request, a request in flight finishes on
// its token (docs/interface-clx.md, "Mid-turn switch"). Writing here, outside
// the supervisor's flush and generation fence, could replace a rotation that
// was never uploaded, and refusing locked the operator out
// (2026-11-29: "account assignment would switch active local sessions").
func (c *Context) StartWithCredentialCheck(ctx context.Context, client Client, localActive bool, apply func(json.RawMessage, string, bool) (bool, error), confirm func(json.RawMessage, string) (bool, error)) (func(), *LeaseResponse, error) {
	if c == nil {
		return func() {}, nil, nil
	}
	c.mu.Lock()
	capable, current := c.Capable, c.AccountID
	c.mu.Unlock()
	if !capable {
		return func() {}, nil, nil
	}
	if localActive && current <= 0 && confirm == nil {
		return nil, nil, errors.New("cannot identify the account used by active native sessions")
	}
	rawID := make([]byte, 16)
	if _, err := rand.Read(rawID); err != nil {
		return nil, nil, err
	}
	id := hex.EncodeToString(rawID)
	// A choice stored for the next launch (`accounts use` without a running
	// session) is a soft preference. For engines without confirm the strict
	// binding of active local sessions wins and keeps the choice for a launch
	// that can honour it. Claude adopts whatever the server binds (above), so
	// it sends the choice also next to running sessions; a scope another
	// lease pins keeps its binding, and the choice is then requested as a
	// live switch of that scope once this launch holds its lease.
	var desired *DesiredAccount
	strict := int64(0)
	if localActive && current > 0 {
		strict = current
		if confirm != nil {
			if desired = c.Desired(); desired != nil {
				strict = 0
			}
		}
	} else {
		desired = c.Desired()
	}
	lease, release, err := c.acquire(ctx, client, id, strict, desired)
	if err != nil {
		return nil, nil, err
	}
	switching := lease.AccountID != current
	var applied, adopted bool
	if localActive && switching {
		if confirm != nil {
			applied, err = confirm(lease.Auth, lease.CanonicalDigest)
			if !applied && err == nil {
				applied, adopted = true, true
			}
		}
		if !applied && err == nil {
			err = fmt.Errorf("account assignment would switch active local sessions: local binding #%d, lease #%d", current, lease.AccountID)
		}
	} else {
		applied, err = apply(lease.Auth, lease.CanonicalDigest, switching)
	}
	if err != nil || !applied {
		release()
		if err == nil {
			err = errors.New("local credentials changed during account assignment")
		}
		return nil, nil, err
	}
	if adopted {
		// The file still holds the running sessions' account.
		c.mu.Lock()
		c.AccountID = lease.AccountID
		c.mu.Unlock()
		c.MarkRepairFrom(current, true)
	} else {
		// The file now holds the leased account's head, whatever it held before.
		c.ClearRepair()
	}
	stop, err := c.establish(ctx, client, id, lease, release, true)
	if err != nil {
		return nil, nil, err
	}
	if confirm != nil && desired != nil && desired.AccountID != lease.AccountID {
		c.requestDesired(ctx, client, desired)
	}
	return stop, lease, nil
}

// acquire reserves a lease for session id. strict names the account active
// local sessions run on (0: none); desired is the soft next-launch choice.
func (c *Context) acquire(ctx context.Context, client Client, id string, strict int64, desired *DesiredAccount) (*LeaseResponse, func(), error) {
	body := map[string]any{"engine": c.Engine, "scope_id": c.ScopeID, "session_id": id}
	if communicator.StateRequired(c.baseURL) {
		body["ownership_mode"] = "connection"
	}
	modes, pending := c.addSwitchModes(body)
	c.addLaunchModel(body)
	if strict > 0 {
		body["account_id"] = strict
	} else if desired != nil {
		body["prefer_account_id"] = desired.AccountID
	}
	var lease LeaseResponse
	if err := acquireLease(ctx, client, body, &lease); err != nil {
		return nil, nil, err
	}
	if strict <= 0 {
		// One-shot: the server has seen the preference, whatever it chose.
		c.consumeDesired(desired)
	}
	release := func() {
		queued, journalErr := communicator.QueueProviderRelease(c.baseURL, c.Engine, id)
		if journalErr != nil {
			fmt.Fprintln(os.Stderr, "cxx: provider release journal:", journalErr)
		}
		if queued && journalErr == nil {
			// The fsynced journal transfers this idempotent obligation to the
			// communicator. Its worker retries until acknowledged; a second
			// synchronous POST only races that worker and delays shell return.
			return
		}
		rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := client.JSON(rctx, http.MethodPost, "/auth/sessions/release", map[string]any{"engine": c.Engine, "session_id": id}, nil, 0); err == nil && queued {
			communicator.AcknowledgeProviderRelease(c.baseURL, id)
		}
	}
	if lease.AccountID <= 0 || lease.SessionID != id || lease.VerificationState != "verified" || len(lease.Auth) == 0 {
		release()
		return nil, nil, errors.New("account assignment did not contain verified credentials")
	}
	c.noteModesRestate(lease.ModesRestate)
	c.noteStatedModes(modes, pending && lease.ModesRestate)
	return &lease, release, nil
}

// requestDesired asks the server to move this scope to the next-launch choice
// when the launch could not start on it (another lease pins the scope). Best
// effort: the choice was consumed, and a refusal leaves the scope where it is.
func (c *Context) requestDesired(ctx context.Context, client Client, desired *DesiredAccount) {
	c.mu.Lock()
	id := c.SessionID
	c.mu.Unlock()
	rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	res, err := RequestSwitch(rctx, client, c.Engine, id, desired.AccountID, "host")
	if err != nil {
		fmt.Fprintln(os.Stderr, "cxx: next-launch account not requested:", err)
		return
	}
	if res == nil || res.AccountSwitch == nil {
		return
	}
	raw, err := json.Marshal(res.AccountSwitch)
	if err != nil {
		return
	}
	generation := res.BindingGeneration
	c.mu.Lock()
	c.observeBindingLocked(bindingFields{AccountID: res.BoundAccountID, BindingGeneration: &generation, AccountSwitch: raw}, false)
	if c.PendingSwitch != nil {
		c.pendingAtLaunch = true
	}
	c.pokeLocked()
	c.mu.Unlock()
}

// establish records an acquired lease locally and keeps it alive: binding
// file, session marker, hook gate and the provider attachment or heartbeat.
// release is called on every failure and by the returned stop.
func (c *Context) establish(ctx context.Context, client Client, id string, lease *LeaseResponse, release func(), launch bool) (func(), error) {
	stateRequired := communicator.StateRequired(c.baseURL)
	c.mu.Lock()
	c.AccountID, c.SessionID, c.AccountLabel = lease.AccountID, id, lease.AccountLabel
	// The acquire named the launch model; a heartbeat follows when the
	// session runs on another one (watchModel).
	c.reportedModel = c.launchModel
	c.observeBindingLocked(lease.binding(), false)
	if launch && c.PendingSwitch != nil {
		// Seen before the native child ran: nothing of the scope's work is
		// gained by waiting for a natural gap first.
		c.pendingAtLaunch = true
	}
	err := c.saveLocked()
	c.mu.Unlock()
	if err != nil {
		release()
		return nil, fmt.Errorf("save account binding: %w", err)
	}
	removeMarker := c.writeSessionMarker(id)
	var removeGate func()
	if c.GateDir() == "" {
		removeGate = c.prepareGate(id)
	} else {
		// A lease-less launch joining keeps the gate its hooks already use.
		removeGate = func() {
			accountgate.Remove(accountgate.Dir(c.markerDir(), id))
			c.mu.Lock()
			c.gateDir = ""
			c.mu.Unlock()
		}
	}
	unmarkedRelease := release
	release = func() { removeGate(); removeMarker(); unmarkedRelease() }
	var initialState *communicator.StateClient
	if stateRequired {
		var stateErr error
		initialState, stateErr = dialWithin(ctx, initialAttachWithin, func(ctx context.Context) (*communicator.StateClient, error) {
			return communicator.DialState(ctx, c.baseURL, communicator.StateScope{Topic: "provider", ProviderSessionID: id, Engine: c.Engine}, communicator.StateAuth{})
		})
		if stateErr != nil {
			release()
			return nil, fmt.Errorf("provider owner attachment required: %w", stateErr)
		}
	}
	hctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		if c.Engine == "claude" {
			// A connection-owned lease sends no periodic heartbeat, so the
			// model a session switches to is reported by its own beat.
			watched := make(chan struct{})
			go func() {
				defer close(watched)
				c.watchModel(hctx, client)
			}()
			defer func() { <-watched }()
		}
		c.keepLease(hctx, client, id, initialState)
	}()
	var once sync.Once
	return func() { once.Do(func() { cancel(); <-done; release() }) }, nil
}

// initialAttachWithin bounds the retries of a launch's first provider
// attachment. A communicator owner that is handed over to a newly installed
// cxx (communicator.md, "Owner handover") drains for up to a few seconds; a
// launch in that gap would otherwise fail with "provider owner attachment
// required" although the replacement owner answers a moment later.
var initialAttachWithin = 10 * time.Second

// dialWithin retries dial until it succeeds, ctx ends or within has passed,
// with a short growing pause between tries. It returns the last error.
func dialWithin(ctx context.Context, within time.Duration, dial func(context.Context) (*communicator.StateClient, error)) (*communicator.StateClient, error) {
	deadline := time.Now().Add(within)
	pause := 200 * time.Millisecond
	for {
		state, err := dial(ctx)
		if err == nil {
			return state, nil
		}
		left := time.Until(deadline)
		if left <= 0 || ctx.Err() != nil || errors.Is(err, communicator.ErrStateUnsupported) {
			return nil, err
		}
		if pause > left {
			pause = left
		}
		select {
		case <-ctx.Done():
			return nil, err
		case <-time.After(pause):
		}
		if pause < time.Second {
			pause *= 2
		}
	}
}

// keepLease holds the provider attachment (or renews a timed lease) until ctx
// ends.
func (c *Context) keepLease(hctx context.Context, client Client, id string, initialState *communicator.StateClient) {
	// A confirmed owner attachment replaces periodic lease renewal. Lost
	// authority retries only that attachment, never reassigning an account.
	refused := 0
	for communicator.StateRequired(c.baseURL) {
		state := initialState
		initialState = nil
		var err error
		if state == nil {
			state, err = communicator.DialState(hctx, c.baseURL, communicator.StateScope{Topic: "provider", ProviderSessionID: id, Engine: c.Engine}, communicator.StateAuth{})
		}
		if err != nil {
			// The server removes a lease whose holder was gone too long
			// (a suspended host) and then refuses the attachment for good.
			// A heartbeat finds that out (404) and re-reserves the same
			// session on the bound account; the next redial succeeds.
			if refused++; refused%redialsPerHeartbeat == 0 {
				_ = c.Heartbeat(hctx, client)
			}
			select {
			case <-hctx.Done():
				return
			case <-time.After(redialEvery):
			}
			continue
		}
		refused = 0
		// The provider stream also carries the server's pause for this
		// lease. A lost stream keeps the last command: its local deadline
		// ends it, and the next snapshot says where the round stands.
	attached:
		for {
			var snapshot providerState
			_, changed, ok := state.Snapshot(&snapshot)
			if ok {
				c.observePause(snapshot.Pause.command(state.ServerNow()), time.Now())
			}
			select {
			case <-hctx.Done():
				state.Close()
				return
			case <-state.Done():
				state.Close()
				break attached
			case <-changed:
			}
		}
	}
	// Without a communicator the lease is timed.
	// Three renewals per five-minute lease TTL; a missed one re-reserves on 404.
	ticker := time.NewTicker(leaseHeartbeatEvery)
	defer ticker.Stop()
	for {
		select {
		case <-hctx.Done():
			return
		case <-ticker.C:
			_ = c.Heartbeat(hctx, client)
		}
	}
}

// StartLeaseless gives a managed Claude launch that holds no provider lease a
// session marker and a hook gate of its own (cxx 0.9.222), so a forced
// boundary holds it like every other session of the scope, and Join can turn
// it into a lease later. Call before ActivateEnvironment; the returned
// cleanup removes both.
func (c *Context) StartLeaseless() func() {
	if c == nil || c.Engine != "claude" {
		return func() {}
	}
	c.mu.Lock()
	if c.SessionID != "" || c.localID != "" {
		c.mu.Unlock()
		return func() {}
	}
	rawID := make([]byte, 16)
	if _, err := rand.Read(rawID); err != nil {
		c.mu.Unlock()
		return func() {}
	}
	id := hex.EncodeToString(rawID)
	c.localID = id
	c.mu.Unlock()
	removeMarker := c.writeMarker(id, true)
	removeGate := c.prepareGate(id)
	return func() {
		c.mu.Lock()
		joined := c.SessionID == id
		c.mu.Unlock()
		if !joined {
			removeGate()
			removeMarker()
		}
	}
}

// Join turns a lease-less launch into a lease of its scope while its native
// child runs (cxx 0.9.222): a launch that started without a lease (the pool
// was not reachable or not on) can still execute the scope's switches. It
// never writes the credentials file: the running child owns it. When the
// server binds the scope to another account than the file's, the binding is
// adopted with an urgent repair, as at launch.
func (c *Context) Join(ctx context.Context, client Client) (func(), *LeaseResponse, error) {
	if c == nil {
		return nil, nil, errors.New("no account pool")
	}
	c.mu.Lock()
	id, current, leased := c.localID, c.AccountID, c.SessionID != ""
	c.mu.Unlock()
	if leased {
		return nil, nil, errors.New("launch already holds a lease")
	}
	if id == "" {
		return nil, nil, errors.New("launch has no local session")
	}
	lease, release, err := c.acquire(ctx, client, id, current, nil)
	if err != nil {
		return nil, nil, err
	}
	if lease.AccountID != current {
		c.mu.Lock()
		c.AccountID = lease.AccountID
		c.mu.Unlock()
		c.MarkRepairFrom(current, true)
	}
	stop, err := c.establish(ctx, client, id, lease, release, false)
	if err != nil {
		return nil, nil, err
	}
	return stop, lease, nil
}

// ActivateEnvironment matches the existing portal environment lifecycle. Only
// identifiers are inherited by the native CLI and its statusline subprocess.
func (c *Context) ActivateEnvironment() func() {
	if c == nil {
		return func() {}
	}
	c.mu.Lock()
	id, session, gate := c.AccountID, c.SessionID, c.gateDir
	c.mu.Unlock()
	// The launch's hooks find their gate through the environment; a launch
	// without one must not inherit the gate of the launch that started it.
	values := map[string]string{"CXX_PROVIDER_ACCOUNT_ID": strconv.FormatInt(id, 10), "CXX_PROVIDER_SESSION_ID": session, accountgate.EnvDir: gate}
	old := map[string]*string{}
	for key, value := range values {
		if previous, ok := os.LookupEnv(key); ok {
			copy := previous
			old[key] = &copy
		} else {
			old[key] = nil
		}
		_ = os.Setenv(key, value)
	}
	return func() {
		for key, value := range old {
			if value == nil {
				_ = os.Unsetenv(key)
			} else {
				_ = os.Setenv(key, *value)
			}
		}
	}
}

func AddEnvironmentBinding(body map[string]any) {
	id, err := strconv.ParseInt(os.Getenv("CXX_PROVIDER_ACCOUNT_ID"), 10, 64)
	if err == nil && id > 0 {
		body["account_id"] = id
	}
	if session := os.Getenv("CXX_PROVIDER_SESSION_ID"); session != "" {
		body["session_id"] = session
	}
}

// BindingSnapshot is the bound account and its binding generation as this
// process holds them now, read together under one lock. A watchdog
// observation records it, so a replayed report can tell whether the scope
// still runs on the account the failed turn ran on.
func (c *Context) BindingSnapshot() (accountID, generation int64) {
	if c == nil {
		return 0, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refreshLocked()
	return c.AccountID, c.BindingGeneration
}

// Binding returns a coherent identifier-only snapshot for the local communicator.
func (c *Context) Binding() (int64, string) {
	if c == nil {
		return 0, ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.AccountID, c.SessionID
}

// BoundGeneration returns the account the scope is bound to and the binding
// generation that bound it (an adoption report names both).
func (c *Context) BoundGeneration() (int64, int64) {
	if c == nil {
		return 0, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.AccountID, c.BindingGeneration
}
