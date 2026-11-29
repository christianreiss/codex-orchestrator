package agentportal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
)

// AccountHandler serves the cxx-agent account tools (`account_status`,
// `account_switch`) inside the launching wrapper, which owns the provider
// lease, the API client and the live-switch supervisor. op is "status" or
// "switch". Every engine's launch registers one (NewAccountHandler).
type AccountHandler func(ctx context.Context, op string, args json.RawMessage) (any, error)

// AccountError carries a structured refusal back to the MCP tool.
type AccountError struct {
	Status  int
	Code    string
	Message string
}

func (e *AccountError) Error() string { return e.Message }

const accountRoutePrefix = "/agent-messaging/provider-account/"

func isAccountRoute(path string) (string, bool) {
	at := strings.LastIndex(path, accountRoutePrefix)
	if at < 0 {
		return "", false
	}
	op := path[at+len(accountRoutePrefix):]
	return op, op == "status" || op == "switch"
}

// SetAccountHandler registers the account tool handler for this launch.
func (r *ConnectionRuntime) SetAccountHandler(h AccountHandler) {
	if r == nil || r.broker == nil {
		return
	}
	r.broker.accountMu.Lock()
	r.broker.accountHandler = h
	r.broker.accountMu.Unlock()
}

func (b *Broker) accountRequest(w http.ResponseWriter, r *http.Request, op string, raw []byte) {
	b.accountMu.Lock()
	handler := b.accountHandler
	b.accountMu.Unlock()
	if handler == nil {
		writeBrokerError(w, http.StatusConflict, "account_switch_unsupported_engine", "This launch serves no account tools: it holds no provider account lease")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	out, err := handler(ctx, op, json.RawMessage(raw))
	if err != nil {
		var accountErr *AccountError
		if errors.As(err, &accountErr) {
			writeBrokerError(w, accountErr.Status, accountErr.Code, accountErr.Message)
			return
		}
		writeBrokerError(w, http.StatusBadGateway, "account_request_failed", err.Error())
		return
	}
	encoded, err := json.Marshal(out)
	if err != nil || len(encoded) == 0 || string(encoded) == "null" {
		encoded = []byte(`{}`)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(encoded)
}

// AccountTools is what NewAccountHandler needs from a launch.
type AccountTools struct {
	// Engine is the launch's engine (codex, claude, grok, kimi).
	Engine string
	Client accountpool.Client
	Pool   *accountpool.Context
}

// NewAccountHandler serves account_status and account_switch for an agent.
//
// Claude switches its running scope within seconds, at the next request of
// every session (also inside a running turn; cxx 0.9.222). Every other
// engine switches live only when the server says this scope can
// (`live_switch` on GET /auth/accounts: the operator turned the engine's live
// switching on and the launch advertises a switch mode). Otherwise the target
// is recorded for the engine's next launch (accountpool.Context.SaveDesired)
// and this session keeps its account.
func NewAccountHandler(t AccountTools) AccountHandler {
	return func(ctx context.Context, op string, args json.RawMessage) (any, error) {
		if op == accountBindingOp {
			// Broker-internal (isAccountRoute never admits it from the socket).
			account, generation := t.Pool.BindingSnapshot()
			return accountBinding{AccountID: account, Generation: generation}, nil
		}
		_, session := t.Pool.Binding()
		if session == "" && t.Engine == "claude" {
			// A Claude launch without a lease of its own (cxx 0.9.222) acts
			// through a leased sibling of its scope: the scope switches as a
			// whole. Without one the choice is recorded for the next launch,
			// which adopts whatever the server binds.
			if live := t.Pool.LiveSessions(); len(live) > 0 {
				session = live[0]
			} else {
				return leaselessAccounts(ctx, t, op, args)
			}
		}
		if session == "" {
			return nil, &AccountError{Status: http.StatusConflict, Code: "account_session_missing", Message: "This launch holds no provider account lease"}
		}
		switch op {
		case "status":
			raw, err := accountpool.ListAccounts(ctx, t.Client, t.Engine, session)
			if err != nil {
				return nil, AccountToolError(err)
			}
			if t.Engine == "claude" {
				return raw, nil
			}
			return withNextLaunch(raw, t.Pool.Desired()), nil
		case "switch":
			target, err := ParseAccountSwitchTarget(args)
			if err != nil {
				return nil, &AccountError{Status: http.StatusBadRequest, Code: "account_switch_target_invalid", Message: err.Error()}
			}
			if t.Engine == "claude" {
				return requestLiveSwitch(ctx, t, session, target)
			}
			raw, err := accountpool.ListAccounts(ctx, t.Client, t.Engine, session)
			if err != nil {
				return nil, AccountToolError(err)
			}
			var view poolview.View
			if err := json.Unmarshal(raw, &view); err != nil {
				return nil, fmt.Errorf("unexpected account pool answer: %w", err)
			}
			if view.LiveSwitch {
				out, err := requestLiveSwitch(ctx, t, session, target)
				var refusal *AccountError
				if err == nil || !errors.As(err, &refusal) || refusal.Code != "account_switch_unsupported_engine" {
					return out, err
				}
			}
			return recordNextLaunch(t, &view, target)
		}
		return nil, &AccountError{Status: http.StatusNotFound, Code: "account_operation_unknown", Message: "Unknown account operation"}
	}
}

// leaselessAccounts serves the account tools of a Claude launch that holds no
// lease while no leased session of its scope runs either.
func leaselessAccounts(ctx context.Context, t AccountTools, op string, args json.RawMessage) (any, error) {
	raw, err := accountpool.ListAccounts(ctx, t.Client, t.Engine, "")
	if err != nil {
		return nil, AccountToolError(err)
	}
	switch op {
	case "status":
		return withNextLaunch(raw, t.Pool.Desired()), nil
	case "switch":
		target, err := ParseAccountSwitchTarget(args)
		if err != nil {
			return nil, &AccountError{Status: http.StatusBadRequest, Code: "account_switch_target_invalid", Message: err.Error()}
		}
		var view poolview.View
		if err := json.Unmarshal(raw, &view); err != nil {
			return nil, fmt.Errorf("unexpected account pool answer: %w", err)
		}
		return recordNextLaunch(t, &view, target)
	}
	return nil, &AccountError{Status: http.StatusNotFound, Code: "account_operation_unknown", Message: "Unknown account operation"}
}

func requestLiveSwitch(ctx context.Context, t AccountTools, session string, target any) (any, error) {
	res, err := accountpool.RequestSwitch(ctx, t.Client, t.Engine, session, target, "agent")
	if err != nil {
		return nil, AccountToolError(err)
	}
	t.Pool.Poke()
	out := map[string]any{"bound_account_id": res.BoundAccountID, "binding_generation": res.BindingGeneration, "account_switch": res.AccountSwitch}
	if res.AccountSwitch == nil {
		out["note"] = "No switch pending: the policy keeps the currently bound account."
	} else {
		switch t.Engine {
		case "claude":
			out["note"] = "Switch requested. It takes effect within seconds, at the next request of every session of this host user, also inside this turn (a request already in flight finishes on the old account); keep working."
		case "grok":
			out["note"] = "Switch requested. It takes effect live, once this launch's Grok sessions are idle; keep working."
		default:
			out["note"] = "Switch requested. It takes effect at this session's next idle point, when the wrapper restarts its backend on the new account; keep working."
		}
	}
	return out, nil
}

// NextLaunchNote is the tool and CLI text for a recorded next-launch choice.
func NextLaunchNote(engine string, target any) string {
	if target == "auto" {
		return fmt.Sprintf("Recorded; the next launch of %s uses the pool policy; this session keeps its account.", engine)
	}
	return fmt.Sprintf("Recorded; applies at the next launch of %s; this session keeps its account.", engine)
}

func recordNextLaunch(t AccountTools, view *poolview.View, target any) (any, error) {
	bound, _ := t.Pool.Binding()
	if view.BoundAccountID != nil {
		bound = *view.BoundAccountID
	}
	out := map[string]any{"bound_account_id": bound, "account_switch": nil, "live_switch": false}
	if target == "auto" {
		if _, err := t.Pool.ClearDesired(); err != nil {
			return nil, fmt.Errorf("clear next-launch account: %w", err)
		}
		out["next_launch_account_id"] = nil
		out["note"] = NextLaunchNote(t.Engine, target)
		return out, nil
	}
	id, _ := target.(int64)
	account, err := ChooseNextLaunchAccount(view, t.Engine, id)
	if err != nil {
		return nil, err
	}
	if err := t.Pool.SaveDesired(account.ID, account.Label, "agent"); err != nil {
		return nil, fmt.Errorf("record next-launch account: %w", err)
	}
	out["next_launch_account_id"] = account.ID
	out["next_launch_account_label"] = account.Label
	out["note"] = NextLaunchNote(t.Engine, target)
	return out, nil
}

// ChooseNextLaunchAccount checks a next-launch target against the pool the
// server listed: it must exist and take work (enabled and verified).
func ChooseNextLaunchAccount(view *poolview.View, engine string, id int64) (*poolview.Account, error) {
	for i := range view.Accounts {
		account := &view.Accounts[i]
		if account.ID != id {
			continue
		}
		if !account.Usable() {
			return nil, &AccountError{Status: http.StatusConflict, Code: "account_switch_target_unavailable", Message: "The target account is not enabled and verified"}
		}
		return account, nil
	}
	return nil, &AccountError{Status: http.StatusNotFound, Code: "account_not_found", Message: fmt.Sprintf("Account #%d is not in the %s pool", id, engine)}
}

// withNextLaunch adds the stored next-launch choice to an account_status answer.
func withNextLaunch(raw json.RawMessage, desired *accountpool.DesiredAccount) any {
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return raw
	}
	if desired == nil {
		doc["next_launch_account"] = nil
	} else {
		doc["next_launch_account"] = map[string]any{"account_id": desired.AccountID, "account_label": desired.AccountLabel, "set_at": desired.SetAt}
	}
	return doc
}

// ParseAccountSwitchTarget reads the tool's `target`: an account id or "auto".
func ParseAccountSwitchTarget(raw json.RawMessage) (any, error) {
	var args struct {
		Target json.RawMessage `json:"target"`
	}
	if json.Unmarshal(raw, &args) != nil || len(args.Target) == 0 {
		return nil, errors.New(`target is required: an account id or "auto"`)
	}
	var name string
	if json.Unmarshal(args.Target, &name) == nil {
		name = strings.TrimSpace(name)
		if name == "auto" {
			return "auto", nil
		}
		return nil, errors.New(`target must be an account id or "auto"`)
	}
	var number float64
	if json.Unmarshal(args.Target, &number) != nil || number < 1 || number != math.Trunc(number) || number > math.MaxInt32 {
		return nil, errors.New(`target must be an account id or "auto"`)
	}
	return int64(number), nil
}

// AccountToolError maps an orchestrator HTTP error of any persona client to a
// structured tool refusal; other errors stay as they are.
func AccountToolError(err error) error {
	var httpErr interface {
		OperatorHTTPResponse() operatorerror.HTTPResponse
	}
	if !errors.As(err, &httpErr) {
		return err
	}
	response := httpErr.OperatorHTTPResponse()
	return &AccountError{Status: response.Status, Code: response.Code, Message: ServerMessage(err)}
}

// ServerMessage is the human sentence of an orchestrator error body, for
// either persona client; without one, the error text.
func ServerMessage(err error) string {
	var described interface{ ServerMessage() string }
	if errors.As(err, &described) {
		return described.ServerMessage()
	}
	var httpErr interface {
		OperatorHTTPResponse() operatorerror.HTTPResponse
	}
	if errors.As(err, &httpErr) {
		var env struct {
			Message string `json:"message"`
			Error   any    `json:"error"`
		}
		if json.Unmarshal([]byte(httpErr.OperatorHTTPResponse().Body), &env) == nil {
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
	}
	return err.Error()
}

// claudeRootTurnIdle maps one root hook event to "no turn running". Stop and
// StopFailure end a turn. A startup/resume/clear SessionStart is idle when no
// turn was observed before it (or the previous state was idle); a compact
// SessionStart can fire inside a turn and keeps the previous state. Every
// other event (prompt, tool, approval, elicitation, session end) is a turn in
// progress or a process going away.
func claudeRootTurnIdle(h ActivityHook, previous, quiet bool) bool {
	switch h.Event {
	case "Stop", "StopFailure":
		return true
	case "SessionStart":
		switch h.Source {
		case "startup", "resume", "clear":
			return previous || quiet
		}
		return previous
	}
	return false
}

// ClaudeTurnIdle reports whether hook evidence proves that the root Claude
// turn is not running. known is false without hook evidence for the current
// native session (non-receiver launches install no activity hooks).
func (r *ConnectionRuntime) ClaudeTurnIdle() (idle, known bool) {
	if r == nil || r.broker == nil {
		return false, false
	}
	b := r.broker
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	return b.claudeTurnIdleLocked()
}

func (b *Broker) claudeTurnIdleLocked() (idle, known bool) {
	if b.session.Engine != "claude" || b.nativeID == "" || b.hookActivityAt.IsZero() || b.hookActivityNativeID != b.nativeID {
		return false, false
	}
	return b.rootTurnIdle, true
}

// SetClaudeTurnObserver registers fn to hear the hook evidence about the root
// Claude turn now and on every later change. fn runs inside the hook path with
// the lifecycle lock held: a turn that starts is published before its prompt
// hook returns, and so before the turn's first request.
func (r *ConnectionRuntime) SetClaudeTurnObserver(fn func(idle, known bool)) {
	if r == nil || r.broker == nil {
		return
	}
	b := r.broker
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	b.turnObserver = fn
	b.observeClaudeTurnLocked()
}

func (b *Broker) observeClaudeTurnLocked() {
	if b.turnObserver == nil || b.session == nil || b.session.Engine != "claude" {
		return
	}
	b.turnObserver(b.claudeTurnIdleLocked())
}

// WhileClaudeTurnIdle runs fn while holding the lock every native lifecycle
// hook takes, so a UserPromptSubmit queues behind fn and cannot start a turn
// in between. fn must be short and local (no network). Without hook evidence
// fn runs unguarded (ran=true, known=false) and the caller relies on its own
// heuristic; with evidence of a running turn fn does not run.
func (r *ConnectionRuntime) WhileClaudeTurnIdle(fn func() error) (ran, known bool, err error) {
	if r == nil || r.broker == nil {
		return true, false, fn()
	}
	b := r.broker
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	idle, known := b.claudeTurnIdleLocked()
	if known && !idle {
		return false, true, nil
	}
	return true, known, fn()
}
