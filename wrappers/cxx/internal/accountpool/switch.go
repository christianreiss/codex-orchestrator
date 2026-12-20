package accountpool

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// SwitchDirective is the server's pending account change for this scope
// (`account_switch`). Its binding_generation is an opaque fence that is echoed
// verbatim when the switch is committed.
type SwitchDirective struct {
	AccountID         int64  `json:"account_id"`
	AccountLabel      string `json:"account_label"`
	BindingGeneration int64  `json:"binding_generation"`
	Reason            string `json:"reason"`
	RequestedAt       string `json:"requested_at"`
	// BoundAccountUsable is false when the account the scope leaves is paused,
	// being removed or no longer verified, so its head cannot confirm a flush. Nil
	// (a server that does not say) means usable: the flush stays strict.
	BoundAccountUsable *bool `json:"bound_account_usable,omitempty"`
	// Urgent: the move cannot wait for the next launch (an explicit
	// operator/host/agent request, or the bound account is exhausted,
	// paused, removed or no longer verified). A restart adapter acts on
	// urgent directives only; balancing moves wait for the next launch.
	// Absent on older servers (false). omitempty keeps Claude's tool output
	// unchanged.
	Urgent bool `json:"urgent,omitempty"`
	// Mode is the switch mode the server chose for this scope
	// (SwitchModeLive or SwitchModeRestart); empty on older servers and for
	// Claude, which always switches live.
	Mode string `json:"mode,omitempty"`
}

// LeavesUnusableAccount reports that the server declared the bound account
// unusable for this directive.
func (d SwitchDirective) LeavesUnusableAccount() bool {
	return d.BoundAccountUsable != nil && !*d.BoundAccountUsable
}

// Adoption reports that a sibling process in the same scope committed a switch.
// The sibling already wrote the native credentials; only identifiers changed.
type Adoption struct {
	PreviousAccountID int64
	AccountID         int64
	AccountLabel      string
}

// bindingFields are the scope metadata carried by acquire, heartbeat, /auth
// and /sync/bootstrap responses. A nil generation means an older server.
type bindingFields struct {
	AccountID         int64           `json:"account_id"`
	AccountLabel      string          `json:"account_label"`
	BindingGeneration *int64          `json:"binding_generation"`
	AccountSwitch     json.RawMessage `json:"account_switch"`
	// PauseCapable: the server counts this lease as able to pause (pause.go).
	// Absent on servers without pause rounds.
	PauseCapable *bool `json:"pause_capable"`
	// ModesRestate: the server has POST /auth/sessions/modes.
	ModesRestate bool `json:"modes_restate"`
	// ModelAccess: whether the bound account serves the lease's model.
	// Absent on older servers.
	ModelAccess *ModelAccess `json:"model_access"`
}

// observeBindingLocked is the single fencing rule for every response:
//   - a generation older than the known one is a stale response and ignored;
//   - a different account is adopted only with a strictly newer generation
//     and only where the caller permits adoption (heartbeat); otherwise the
//     response is ignored entirely so a later heartbeat can still adopt;
//   - a present `account_switch` replaces the pending directive (null clears
//     it); an absent key leaves it untouched. A directive naming the bound
//     account is nothing to do.
func (c *Context) observeBindingLocked(f bindingFields, allowAdopt bool) *Adoption {
	if f.PauseCapable != nil {
		c.pauseCapable = f.PauseCapable
	}
	if f.ModesRestate {
		c.modesRestate = true
	}
	// An answer about model access belongs to the account it names; a stale
	// generation's answer is not kept (model.go, ModelAccessLanded).
	if f.ModelAccess != nil && (f.BindingGeneration == nil || *f.BindingGeneration >= c.BindingGeneration) {
		access := *f.ModelAccess
		c.modelAccess, c.modelAccessAccount = &access, f.AccountID
	}
	if f.BindingGeneration == nil {
		return nil
	}
	gen := *f.BindingGeneration
	if gen < c.BindingGeneration {
		return nil
	}
	var adopted *Adoption
	if f.AccountID > 0 && c.AccountID > 0 && f.AccountID != c.AccountID {
		if !allowAdopt || gen <= c.BindingGeneration {
			return nil
		}
		adopted = &Adoption{PreviousAccountID: c.AccountID, AccountID: f.AccountID, AccountLabel: f.AccountLabel}
		c.AccountID = f.AccountID
		c.AccountLabel = f.AccountLabel
		c.notePoolLocked()
		_ = c.saveLocked()
	} else if f.AccountID == c.AccountID && f.AccountLabel != "" {
		c.AccountLabel = f.AccountLabel
	}
	c.BindingGeneration = gen
	if len(f.AccountSwitch) > 0 {
		var directive *SwitchDirective
		if string(f.AccountSwitch) != "null" {
			var d SwitchDirective
			if json.Unmarshal(f.AccountSwitch, &d) == nil && d.AccountID > 0 && d.AccountID != c.AccountID && !c.heldLocked(&d) {
				directive = &d
			}
		}
		c.setPendingLocked(directive)
		if directive != nil {
			c.pokeLocked()
		}
	} else if adopted != nil && c.PendingSwitch != nil && c.PendingSwitch.AccountID == c.AccountID {
		c.PendingSwitch = nil
	}
	return adopted
}

// setPendingLocked replaces the pending directive and starts its clock when
// it is a new request (account, generation or request time differ).
func (c *Context) setPendingLocked(d *SwitchDirective) {
	if d != nil && !sameRequest(c.PendingSwitch, d) {
		c.pendingSince, c.pendingAtLaunch = time.Now(), false
	}
	c.PendingSwitch = d
}

func sameRequest(a, b *SwitchDirective) bool {
	return a != nil && b != nil && a.AccountID == b.AccountID && a.BindingGeneration == b.BindingGeneration && a.RequestedAt == b.RequestedAt
}

// Forced boundaries (cxx 0.9.222). A switch normally waits for a moment in
// which no session of the scope runs a turn, or for a pause round the server
// drives. Neither is guaranteed: two busy sessions may never leave a common
// gap, and sessions started before pausing existed cannot be paused by the
// server. So a switch that must not wait is forced after a bound: the wrapper
// holds every gated session of the scope at its next hook itself and switches
// there (lifecycle/account_force.go).
const (
	// SwitchForceAfter bounds the wait for a natural gap when the directive is
	// urgent: an explicit request (operator, host, agent), or the bound
	// account is unusable or at its hand-over ceiling (the server's
	// switchUrgent, sent as `urgent`).
	SwitchForceAfter = 150 * time.Second
	// SwitchForceAfterBalancing bounds the wait for a balancing move. It
	// costs nothing to wait, so the bound is long; it only makes sure the
	// scope converges at all.
	SwitchForceAfterBalancing = 20 * time.Minute
	// RepairForceAfter bounds how long the credentials file may lag a binding
	// the server already committed. The flag is set before every commit and
	// clears within seconds when the write goes through.
	RepairForceAfter = 150 * time.Second
)

// ForceDue reports that the pending switch, or the pending repair, may no
// longer wait for a natural gap, and why.
func (c *Context) ForceDue(now time.Time) (bool, string) {
	if c == nil {
		return false, ""
	}
	c.mu.Lock()
	pending, since, atLaunch := c.PendingSwitch, c.pendingSince, c.pendingAtLaunch
	c.mu.Unlock()
	if pending != nil {
		urgent := pending.Urgent || pending.LeavesUnusableAccount()
		var age time.Duration
		if !since.IsZero() {
			age = now.Sub(since)
		}
		if at, err := time.Parse(time.RFC3339, pending.RequestedAt); err == nil && (since.IsZero() || at.Before(since)) && at.Before(now) {
			// Requested before this process saw it: a launch joining a scope
			// whose switch has waited for an hour does not start the clock again.
			age = now.Sub(at)
		}
		switch {
		case urgent && atLaunch:
			return true, "urgent switch pending at launch"
		case urgent && age >= SwitchForceAfter:
			return true, "urgent switch pending for " + age.Round(time.Second).String()
		case age >= SwitchForceAfterBalancing:
			return true, "switch pending for " + age.Round(time.Second).String()
		}
		return false, ""
	}
	if info, ok := c.Repair(); ok {
		if info.Urgent {
			return true, "binding moved; credentials file follows now"
		}
		if age := now.Sub(info.Since); age >= RepairForceAfter {
			return true, "credentials file behind its binding for " + age.Round(time.Second).String()
		}
	}
	return false, ""
}

// PendingSince is when the pending directive was first seen by this process
// (zero: none).
func (c *Context) PendingSince() time.Time {
	if c == nil {
		return time.Time{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.PendingSwitch == nil {
		return time.Time{}
	}
	return c.pendingSince
}

func (c *Context) pokeLocked() {
	if c.wake == nil {
		c.wake = make(chan struct{}, 1)
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// SwitchWake fires when a new directive arrives or a heartbeat is requested.
func (c *Context) SwitchWake() <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.wake == nil {
		c.wake = make(chan struct{}, 1)
	}
	return c.wake
}

// Poke asks the switch supervisor to heartbeat now (communicator push).
func (c *Context) Poke() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.pokeLocked()
	c.mu.Unlock()
}

// SwitchSignal follows the count of pushed account_switch frames in a launch's
// auth status. A new count asks for a heartbeat now, so the directive is fetched
// without waiting for the next regular one.
type SwitchSignal struct{ last atomic.Int64 }

func (s *SwitchSignal) Observe(pool *Context, count int64) {
	if s.last.Swap(count) != count {
		pool.Poke()
	}
}

// OnAdopt registers the callback run after a sibling's switch was adopted.
func (c *Context) OnAdopt(fn func(Adoption)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.onAdopt = fn
	c.mu.Unlock()
}

func (c *Context) notifyAdopted(a *Adoption) {
	if a == nil {
		return
	}
	c.mu.Lock()
	fn := c.onAdopt
	c.mu.Unlock()
	if fn != nil {
		fn(*a)
	}
}

// Pending returns a copy of the pending directive, if any.
func (c *Context) Pending() *SwitchDirective {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.PendingSwitch == nil {
		return nil
	}
	copy := *c.PendingSwitch
	return &copy
}

// Label returns the bound account label known to this process.
func (c *Context) Label() string {
	if c == nil {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.AccountLabel
}

// SwitchDropHold is how long a dropped directive stays dropped when a
// heartbeat repeats exactly the same request (account, binding generation
// and requested_at). A request the server issues again carries a new
// requested_at and arms at once, so a target proven seconds after a refusal
// is not held back; only a request left pending unchanged (a 401, which the
// server does not withdraw) waits.
const SwitchDropHold = 5 * time.Minute

// DropPending forgets d when it is still the pending directive (a commit the
// server refused for good). The same directive repeated by a heartbeat is not
// armed again for SwitchDropHold, so a refusal cannot turn into a commit loop.
func (c *Context) DropPending(d SwitchDirective) {
	c.dropPending(d, SwitchDropHold)
}

// SwitchUnarmedHold is how long a directive refused as
// account_switch_unsupported_engine stays dropped while this launch has
// armed switch modes of its own. The server answers that when the scope's
// modes intersect to nothing, which a sibling launch causes for as long as
// it has not armed yet (a Codex launch until its app-server attaches, up
// to two minutes); waiting the full SwitchDropHold for it would park an
// urgent quota move for five minutes.
const SwitchUnarmedHold = time.Minute

// DropUnsupported drops d after an account_switch_unsupported_engine
// refusal: for SwitchUnarmedHold when this launch is armed (a sibling may
// still be arming), else for SwitchDropHold.
func (c *Context) DropUnsupported(d SwitchDirective) {
	c.mu.Lock()
	armed := len(c.armedModes) > 0
	c.mu.Unlock()
	if armed {
		c.dropPending(d, SwitchUnarmedHold)
		return
	}
	c.dropPending(d, SwitchDropHold)
}

func (c *Context) dropPending(d SwitchDirective, hold time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.PendingSwitch != nil && c.PendingSwitch.AccountID == d.AccountID && c.PendingSwitch.BindingGeneration == d.BindingGeneration {
		c.PendingSwitch = nil
	}
	c.dropped = &droppedSwitch{AccountID: d.AccountID, BindingGeneration: d.BindingGeneration, RequestedAt: d.RequestedAt, At: time.Now(), Hold: hold}
}

type droppedSwitch struct {
	AccountID         int64
	BindingGeneration int64
	RequestedAt       string
	At                time.Time
	Hold              time.Duration
}

// heldLocked reports a directive dropped within SwitchDropHold.
func (c *Context) heldLocked(d *SwitchDirective) bool {
	return d != nil && c.dropped != nil && c.dropped.AccountID == d.AccountID &&
		c.dropped.BindingGeneration == d.BindingGeneration && c.dropped.RequestedAt == d.RequestedAt &&
		time.Since(c.dropped.At) < c.dropped.Hold
}

// Heartbeat renews the lease and refreshes generation and directive. It is
// also the "heartbeat now" of a communicator push. A host that slept past the
// five-minute TTL resumes with a lease the server has already reaped while
// the native credentials still belong to the bound account, so a 404
// re-reserves the same session ID on the current account; the child's
// inherited session binding stays valid. Returned auth is discarded: the
// child may have rotated past it.
func (c *Context) Heartbeat(ctx context.Context, client Client) error {
	return c.heartbeat(ctx, client, true)
}

// heartbeat is Heartbeat; restate also repeats a failed statement of the
// armed switch modes after a successful beat.
func (c *Context) heartbeat(ctx context.Context, client Client, restate bool) error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	id, account := c.SessionID, c.AccountID
	c.mu.Unlock()
	if id == "" {
		return nil
	}
	callCtx, stop := context.WithTimeout(ctx, 5*time.Second)
	var beat bindingFields
	body := map[string]any{"engine": c.Engine, "session_id": id}
	// The model the lease's session runs on now (Claude): what its hooks or
	// statusline saw, else the launch model.
	model := c.CurrentModel()
	if model != "" {
		body["model"] = model
	}
	err := client.JSON(callCtx, http.MethodPost, "/auth/sessions/heartbeat", body, &beat, 0)
	stop()
	if err == nil {
		c.mu.Lock()
		if model != "" {
			c.reportedModel = model
		}
		adopted := c.observeBindingLocked(beat, true)
		c.mu.Unlock()
		c.notifyAdopted(adopted)
		// A statement of the armed modes that failed is repeated here; the
		// lease keeps what the server last accepted until then. Nothing is
		// printed: the native TUI owns the terminal.
		if restate {
			_ = c.restateModes(ctx, client)
		}
		return nil
	}
	var status interface{ HTTPStatus() int }
	if !errors.As(err, &status) || status.HTTPStatus() != http.StatusNotFound {
		return err
	}
	callCtx, stop = context.WithTimeout(ctx, 15*time.Second)
	defer stop()
	var lease LeaseResponse
	body = map[string]any{"engine": c.Engine, "scope_id": c.ScopeID, "session_id": id, "account_id": account}
	// The re-reserved lease states again what this launch's running
	// supervisor can do on a switch (pending before it runs), and its launch
	// model; the model it runs on now follows with the next heartbeat.
	modes, pending := c.addSwitchModes(body)
	c.addLaunchModel(body)
	if communicator.StateRequired(c.baseURL) {
		// The lease was connection-owned; a timed one could not carry the
		// provider attachment this launch keeps redialing.
		body["ownership_mode"] = "connection"
	}
	if err := client.JSON(callCtx, http.MethodPost, "/auth/sessions", body, &lease, 0); err != nil {
		return err
	}
	if lease.SessionID != id || lease.AccountID != account {
		_ = client.JSON(callCtx, http.MethodPost, "/auth/sessions/release", map[string]any{"engine": c.Engine, "session_id": id}, nil, 0)
		return errors.New("lease re-reservation returned another account")
	}
	c.noteModesRestate(lease.ModesRestate)
	c.noteStatedModes(modes, pending && lease.ModesRestate)
	c.mu.Lock()
	// The new lease row knows the launch model only: a session on another
	// one is reported again (watchModel).
	c.reportedModel = c.launchModel
	// The server had no lease of this session left, so the generation it
	// answers with is the scope's current one, also when it is lower than
	// the one remembered here (a scope whose rows were all gone used to
	// start again at 1). Keeping the higher number would fence off every
	// later directive. A directive issued under the old count is void.
	if lease.BindingGeneration != nil && *lease.BindingGeneration < c.BindingGeneration {
		c.BindingGeneration = *lease.BindingGeneration
		c.PendingSwitch = nil
	}
	c.observeBindingLocked(lease.binding(), false)
	c.mu.Unlock()
	return nil
}

// ErrorCoder is implemented by orchestrator HTTP errors.
type ErrorCoder interface{ ErrorCode() string }

// SwitchErrorCode returns the machine code of a switch refusal, if any.
func SwitchErrorCode(err error) string {
	var coded ErrorCoder
	if errors.As(err, &coded) {
		return coded.ErrorCode()
	}
	return ""
}

// SwitchCommitFinal reports a commit refusal that retrying the same directive
// cannot change: the directive is stale, the engine cannot switch, the target
// is unavailable or its login is not proven right now
// (`account_switch_target_unproven`; the server withdraws such a request), or
// the commit was refused as unauthorized (401). Retrying those looped every
// RetryEvery for as long as the directive stayed pending.
func SwitchCommitFinal(err error) bool {
	switch SwitchErrorCode(err) {
	case "account_switch_stale", "account_switch_target_unavailable", "account_switch_target_unproven", "account_switch_unsupported_engine":
		return true
	}
	var status interface{ HTTPStatus() int }
	return errors.As(err, &status) && status.HTTPStatus() == http.StatusUnauthorized
}

// CommitSwitch performs the server half of a pending directive. Callers flush
// the old account first and write the returned credentials afterwards.
func (c *Context) CommitSwitch(ctx context.Context, client Client, d SwitchDirective) (*LeaseResponse, error) {
	return c.commitSwitch(ctx, client, d, false)
}

// ReportUnfinishedSwitch repeats a commit the server already performed (it
// answers the repeat with the same credentials) and tells it that this host
// has not been able to write them, so the gap shows in the audit log.
func (c *Context) ReportUnfinishedSwitch(ctx context.Context, client Client, d SwitchDirective) error {
	_, err := c.commitSwitch(ctx, client, d, true)
	return err
}

func (c *Context) commitSwitch(ctx context.Context, client Client, d SwitchDirective, unfinished bool) (*LeaseResponse, error) {
	c.mu.Lock()
	id := c.SessionID
	c.mu.Unlock()
	body := map[string]any{"engine": c.Engine, "session_id": id, "scope_id": c.ScopeID, "account_id": d.AccountID, "binding_generation": d.BindingGeneration}
	if c.restartOnly() {
		// The launch moves by restarting its backend; the server words the
		// session notice for that.
		body["switch_mode"] = SwitchModeRestart
	}
	if unfinished {
		body["credential_write"] = "unfinished"
	} else if pause, _, ok := c.Pause(time.Now()); ok && pause.Ready {
		// The commit happens inside a pause round; the server refuses it when
		// that round is over, because the sessions are then running again.
		body["pause_round"] = pause.Round
	}
	var out LeaseResponse
	if err := client.JSON(ctx, http.MethodPost, "/auth/sessions/switch", body, &out, 0); err != nil {
		return nil, err
	}
	if out.AccountID != d.AccountID || out.VerificationState != "verified" || len(out.Auth) == 0 {
		return nil, errors.New("account switch did not return verified credentials for the requested account")
	}
	return &out, nil
}

// restartOnly reports a launch that can switch only by restarting its
// native backend (it advertises "restart" and not "live").
func (c *Context) restartOnly() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	restart := false
	for _, mode := range c.SwitchModes {
		switch mode {
		case SwitchModeLive:
			return false
		case SwitchModeRestart:
			restart = true
		}
	}
	return restart
}

// ApplySwitch records a committed switch locally and returns the previous
// account. The binding file follows so statusline and siblings see it.
func (c *Context) ApplySwitch(res *LeaseResponse) (int64, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	previous, label := c.AccountID, c.AccountLabel
	c.AccountID = res.AccountID
	c.AccountLabel = res.AccountLabel
	if previous != res.AccountID {
		c.notePoolLocked()
	}
	if res.BindingGeneration != nil && *res.BindingGeneration > c.BindingGeneration {
		c.BindingGeneration = *res.BindingGeneration
	}
	if c.PendingSwitch != nil && (c.PendingSwitch.AccountID == res.AccountID || c.PendingSwitch.BindingGeneration < c.BindingGeneration) {
		c.PendingSwitch = nil
	}
	return previous, label, c.saveLocked()
}

// SwitchRequestResult is the response of POST /auth/sessions/switch-request.
type SwitchRequestResult struct {
	BoundAccountID    int64            `json:"bound_account_id"`
	BindingGeneration int64            `json:"binding_generation"`
	AccountSwitch     *SwitchDirective `json:"account_switch"`
}

// RequestSwitch asks the server to set a desired account for the scope of
// sessionID. target is a positive account id or "auto".
func RequestSwitch(ctx context.Context, client Client, engine, sessionID string, target any, reason string) (*SwitchRequestResult, error) {
	switch v := target.(type) {
	case int64:
		if v <= 0 {
			return nil, errors.New("account id must be positive")
		}
	case string:
		if v != "auto" {
			return nil, errors.New(`target must be an account id or "auto"`)
		}
	default:
		return nil, errors.New(`target must be an account id or "auto"`)
	}
	if sessionID == "" {
		return nil, errors.New("no live session")
	}
	body := map[string]any{"engine": engine, "session_id": sessionID, "account_id": target, "reason": reason}
	var out SwitchRequestResult
	if err := client.JSON(ctx, http.MethodPost, "/auth/sessions/switch-request", body, &out, 0); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListAccounts reads GET /auth/accounts. sessionID is optional.
func ListAccounts(ctx context.Context, client Client, engine, sessionID string) (json.RawMessage, error) {
	query := url.Values{"engine": {engine}}
	if sessionID != "" {
		query.Set("session_id", sessionID)
	}
	var raw json.RawMessage
	if err := client.JSON(ctx, http.MethodGet, "/auth/accounts?"+query.Encode(), nil, &raw, 1); err != nil {
		return nil, err
	}
	return raw, nil
}

// The repair flag marks a scope whose credentials file may not belong to the
// account the scope is bound to: a switch was committed and its write is
// outstanding, a sibling's switch was adopted unverified, or a sync found the
// file to be another account's login. It is a file next to the binding so it
// survives the process and reaches every wrapper of the scope. Only a write
// of the bound account's credentials, or a sync that finds them in place,
// clears it.
func (c *Context) repairPath() string {
	return strings.TrimSuffix(c.path, ".json") + ".repair"
}

// RepairInfo is what the repair flag records (cxx 0.9.222; older wrappers
// wrote only the time, which still reads as Since).
type RepairInfo struct {
	Since time.Time `json:"since"`
	// FromAccountID is the account the credentials file held when the flag
	// was set (0: unknown); BoundAccountID the binding it has to follow.
	FromAccountID  int64 `json:"from_account_id,omitempty"`
	BoundAccountID int64 `json:"bound_account_id,omitempty"`
	// Urgent: the file must follow at the next safe point, without waiting
	// for a natural gap first (a launch found the binding moved).
	Urgent bool `json:"urgent,omitempty"`
}

// MarkRepair sets the repair flag. Best effort: without it the next sync
// still detects the mismatch. The file is assumed to hold the account this
// process is bound to right now (the flag is set before a commit).
func (c *Context) MarkRepair() {
	if c == nil || c.path == "" {
		return
	}
	c.mu.Lock()
	from := c.AccountID
	c.mu.Unlock()
	c.MarkRepairFrom(from, false)
}

// MarkRepairFrom sets the repair flag for a file that holds account from. An
// existing flag keeps its age; urgent upgrades it.
func (c *Context) MarkRepairFrom(from int64, urgent bool) {
	if c == nil || c.path == "" {
		return
	}
	info, exists := c.Repair()
	if exists && (info.Urgent || !urgent) {
		return
	}
	if !exists {
		info = RepairInfo{Since: time.Now().UTC(), FromAccountID: from}
	}
	c.mu.Lock()
	info.BoundAccountID = c.AccountID
	c.mu.Unlock()
	if info.FromAccountID <= 0 {
		info.FromAccountID = from
	}
	info.Urgent = info.Urgent || urgent
	raw, err := json.Marshal(info)
	if err != nil {
		return
	}
	tmp := c.repairPath() + ".tmp"
	if os.WriteFile(tmp, append(raw, '\n'), 0o600) != nil || os.Rename(tmp, c.repairPath()) != nil {
		_ = os.Remove(tmp)
	}
}

// Repair reads the repair flag.
func (c *Context) Repair() (RepairInfo, bool) {
	if c == nil || c.path == "" {
		return RepairInfo{}, false
	}
	stat, err := os.Stat(c.repairPath())
	if err != nil {
		return RepairInfo{}, false
	}
	var info RepairInfo
	raw, err := os.ReadFile(c.repairPath())
	if err == nil && json.Unmarshal(raw, &info) != nil {
		info = RepairInfo{}
		if at, perr := time.Parse(time.RFC3339, strings.TrimSpace(string(raw))); perr == nil {
			info.Since = at
		}
	}
	if info.Since.IsZero() || info.Since.After(stat.ModTime().Add(time.Minute)) {
		info.Since = stat.ModTime()
	}
	return info, true
}

func (c *Context) RepairPending() bool {
	if c == nil || c.path == "" {
		return false
	}
	_, err := os.Stat(c.repairPath())
	return err == nil
}

// RepairSince is when the repair flag was set (zero: not set). The flag is
// also set for moments that pass by themselves, before every commit and on
// every adoption of a sibling's switch, so its age tells a write that is
// really outstanding from one that is merely not confirmed yet.
func (c *Context) RepairSince() time.Time {
	info, ok := c.Repair()
	if !ok {
		return time.Time{}
	}
	return info.Since
}

func (c *Context) ClearRepair() {
	if c == nil || c.path == "" {
		return
	}
	_ = os.Remove(c.repairPath())
}

func (l *LeaseResponse) binding() bindingFields {
	return bindingFields{AccountID: l.AccountID, AccountLabel: l.AccountLabel, BindingGeneration: l.BindingGeneration, AccountSwitch: l.AccountSwitch, ModesRestate: l.ModesRestate, ModelAccess: l.ModelAccess}
}
