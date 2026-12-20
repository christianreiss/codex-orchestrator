package accountpool

// Model access (Claude, cxx 1.1.10). Claude Mythos models are served only by
// accounts verified in Anthropic's Cyber Verification Program, which the
// operator flags on the server. A scope with a Mythos session may only move
// to a flagged account, and a Mythos launch must land on one. The server
// learns the launch model from every acquire (`model`) and the model the
// lease's session runs on now from every heartbeat (`model`): what the
// session's hooks or its statusline recorded in the gate's model.json, else
// the launch model. Its answers may carry `model_access`.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
)

// ModelAccess is the server's `model_access`: which model class the lease
// needs ("mythos" or none), whether the bound account serves it, and whether
// the server asked the scope's supervisors to move to an account that does.
type ModelAccess struct {
	Required        *string `json:"required"`
	Satisfied       bool    `json:"satisfied"`
	SwitchRequested bool    `json:"switch_requested"`
}

// SwitchBeforeLaunch reports a launch that joined a scope bound to an account
// that cannot serve its model, while the server already asked the scope to
// move. Nil (an older server) never waits.
func (a *ModelAccess) SwitchBeforeLaunch() bool {
	return a != nil && !a.Satisfied && a.SwitchRequested
}

// ModelAccountUnavailableCode is the acquire refusal (409) when no enabled
// CVP-verified account has room for a Mythos launch.
const ModelAccountUnavailableCode = "mythos_account_unavailable"

// ModelAccountUnavailable returns the server's sentence when err is that
// refusal. A Mythos launch never falls back to another model.
func ModelAccountUnavailable(err error) (string, bool) {
	if err == nil || SwitchErrorCode(err) != ModelAccountUnavailableCode {
		return "", false
	}
	var status interface{ HTTPStatus() int }
	if errors.As(err, &status) && status.HTTPStatus() != http.StatusConflict {
		return "", false
	}
	message := ""
	var server interface{ ServerMessage() string }
	if errors.As(err, &server) {
		message = strings.TrimSpace(server.ServerMessage())
	}
	if message == "" {
		message = "no enabled CVP-verified Claude account has room for a Mythos session"
	}
	return message, true
}

// leaseModelMax is the longest model id the server stores on a lease
// (provider_account_sessions.model); a longer one is refused with 422, which
// would fail every heartbeat, so it is not sent at all.
const leaseModelMax = 128

// leaseModel trims a model id and drops one the server would refuse.
func leaseModel(model string) string {
	model = strings.TrimSpace(model)
	if len(model) > leaseModelMax {
		return ""
	}
	return model
}

// SetLaunchModel records the model the launch selected (as the user gave it;
// the server canonicalizes). Every acquire names it. Claude only; call it
// before Start.
func (c *Context) SetLaunchModel(model string) {
	if c == nil || c.Engine != "claude" {
		return
	}
	c.mu.Lock()
	c.launchModel = leaseModel(model)
	c.mu.Unlock()
}

// addLaunchModel names the launch model in an acquire body (also the repeat
// acquire of a restatement and a heartbeat's re-reservation, which overwrite
// the lease row). Nothing for other engines or an unknown model.
func (c *Context) addLaunchModel(body map[string]any) {
	if c == nil || c.Engine != "claude" {
		return
	}
	c.mu.Lock()
	model := c.launchModel
	c.mu.Unlock()
	if model != "" {
		body["model"] = model
	}
}

// CurrentModel is the model the lease's session runs on now: the gate's
// model.json, else the launch model ("" when neither is known or the engine
// is not Claude).
func (c *Context) CurrentModel() string {
	if c == nil || c.Engine != "claude" {
		return ""
	}
	c.mu.Lock()
	dir, launch := c.gateDir, c.launchModel
	c.mu.Unlock()
	if record, ok := accountgate.ReadModel(dir); ok {
		if model := leaseModel(record.Model); model != "" {
			return model
		}
	}
	return launch
}

// addCurrentModel names the model the session runs on now in an acquire that
// rewrites an existing lease row (a restatement): the launch model alone
// would undo what a heartbeat reported. Returns what it named ("" for none).
func (c *Context) addCurrentModel(body map[string]any) string {
	model := c.CurrentModel()
	if model != "" {
		body["model"] = model
	}
	return model
}

// ModelAccess returns a copy of the server's last `model_access` for this
// lease (nil: none, or an older server).
func (c *Context) ModelAccess() *ModelAccess {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.modelAccess == nil {
		return nil
	}
	access := *c.modelAccess
	return &access
}

// modelWatchEvery is how often a Claude lease looks at its gate's model.json;
// modelBeatRetry how long it waits after a heartbeat that failed.
var (
	modelWatchEvery = 3 * time.Second
	modelBeatRetry  = 30 * time.Second
)

// watchModel sends a heartbeat as soon as the session's model differs from
// the one the server last heard, instead of waiting for the next regular
// beat (a connection-owned lease has none).
func (c *Context) watchModel(ctx context.Context, client Client) {
	ticker := time.NewTicker(modelWatchEvery)
	defer ticker.Stop()
	var failedAt time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		model := c.CurrentModel()
		c.mu.Lock()
		changed := model != "" && model != c.reportedModel
		c.mu.Unlock()
		if !changed || (!failedAt.IsZero() && time.Since(failedAt) < modelBeatRetry) {
			continue
		}
		if err := c.Heartbeat(ctx, client); err != nil {
			failedAt = time.Now()
			continue
		}
		failedAt = time.Time{}
	}
}

// ModelAccessLanded reports that the launch may start its native CLI: the
// server says the bound account serves the launch's model, this process holds
// that binding, no switch is pending, and the credentials file follows the
// binding (no repair flag: a commit or an adoption sets it before the binding
// moves, and only a write or a check of the bound account's credentials
// clears it).
func (c *Context) ModelAccessLanded() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	access, account, bound, pending := c.modelAccess, c.modelAccessAccount, c.AccountID, c.PendingSwitch
	c.mu.Unlock()
	if access == nil || !access.Satisfied || pending != nil {
		return false
	}
	if account > 0 && account != bound {
		return false
	}
	return !c.RepairPending()
}

// ErrModelAccessTimeout: the scope did not reach an account that serves the
// launch's model in time.
var ErrModelAccessTimeout = errors.New("the scope did not move to an account that serves this model in time")

// AwaitModelAccess heartbeats every `every` until ModelAccessLanded, for at
// most within. The switch itself is performed by the scope's supervisors,
// this launch's included; the heartbeat fetches the server's answer and
// adopts a switch a sibling committed.
func (c *Context) AwaitModelAccess(ctx context.Context, client Client, every, within time.Duration) error {
	if c == nil {
		return nil
	}
	deadline := time.Now().Add(within)
	for {
		if c.ModelAccessLanded() {
			return nil
		}
		left := time.Until(deadline)
		if left <= 0 {
			return ErrModelAccessTimeout
		}
		wait := every
		if wait > left {
			wait = left
		}
		if !sleepCtx(ctx, wait) {
			return fmt.Errorf("waiting for a model-capable account: %w", ctx.Err())
		}
		_ = c.Heartbeat(ctx, client)
	}
}
