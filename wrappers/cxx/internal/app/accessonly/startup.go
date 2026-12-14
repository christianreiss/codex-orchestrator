package accessonly

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// StartupHost is the host block of a launch's /auth answer.
type StartupHost struct {
	FQDN        string   `json:"fqdn"`
	Secure      bool     `json:"secure"`
	APICalls    int64    `json:"api_calls"`
	Engines     string   `json:"engines"`
	EnginesList []string `json:"engines_list"`
	// FleetDisabledEngines is nil on servers that predate the fleet switch.
	FleetDisabledEngines []string `json:"fleet_disabled_engines"`
}

// StartupAuthCore is what the launch's /auth read needs from an engine.
type StartupAuthCore interface {
	ParseCore
	// PollApproval runs the insecure-host approval box (the engine's
	// replaceable seam, read at call time).
	PollApproval(ctx context.Context, checker terminalui.AuthChecker, every time.Duration, minimal bool) (bool, error)
	// RequestMaintenanceNow forces background maintenance past its cooldown
	// (the engine's replaceable seam, read at call time).
	RequestMaintenanceNow(engine, configPath string) error
}

// authChecker adapts the shared client to the insecure-host approval box.
// Any answer other than "still waiting" resolves the poll; the launch then
// re-reads /auth and reports the real outcome (approved, denied, or an auth
// error such as a required login) instead of polling forever.
type authChecker[A any] struct {
	client *orchestrator.Client
	engine string
	status func(*A) string
}

func (c authChecker[A]) CheckAuthStatus(ctx context.Context) (string, string, error) {
	var out A
	err := c.client.JSON(ctx, http.MethodPost, "/auth", map[string]any{"engine": c.engine, "command": "retrieve", "metadata_only": true}, &out, 0)
	if status := orchestrator.InsecureStatusFromError(err); status != "" {
		return status, "", nil
	}
	var httpErr *orchestrator.HTTPError
	if errors.As(err, &httpErr) {
		return "error", httpErr.Code, nil
	}
	if err != nil {
		return "", "", err
	}
	return strings.ToLower(strings.TrimSpace(c.status(&out))), "", nil
}

// RetrieveStartupAuth reads the engine's /auth status into the engine's own
// answer type A; status reads A's status. An insecure host waiting for
// operator approval enters the same approval box as cdx/clx when interactive;
// headless launches refuse with the actionable instruction instead of hanging.
func RetrieveStartupAuth[A any](ctx context.Context, core StartupAuthCore, client *orchestrator.Client, headless, minimal bool, stderr io.Writer, status func(*A) string) (A, error) {
	engine := core.Engine()
	var auth A
	err := client.JSON(ctx, http.MethodPost, "/auth", map[string]any{"engine": engine, "command": "retrieve", "metadata_only": true}, &auth, 0)
	switch orchestrator.InsecureStatusFromError(err) {
	case "":
		return auth, err
	case "insecure-denied":
		return auth, errors.New("insecure host approval was denied; ask an operator to enable this host window at " + consolelink.Place())
	}
	if headless || !IsTerminal(stderr) {
		return auth, errors.New("insecure host approval is required; open " + consolelink.Place() + ", enable this host window, then retry")
	}
	resolved, pollErr := core.PollApproval(ctx, authChecker[A]{client: client, engine: engine, status: status}, 5*time.Second, minimal)
	if pollErr != nil && !errors.Is(pollErr, context.Canceled) {
		return auth, pollErr
	}
	if !resolved {
		return auth, errors.New("insecure host approval is still pending")
	}
	var zero A
	auth = zero
	err = client.JSON(ctx, http.MethodPost, "/auth", map[string]any{"engine": engine, "command": "retrieve", "metadata_only": true}, &auth, 0)
	if status := orchestrator.InsecureStatusFromError(err); status != "" {
		return auth, errors.New("insecure host approval is still pending")
	}
	return auth, err
}

// IsTerminal reports a character device behind w.
func IsTerminal(w io.Writer) bool {
	f, ok := w.(*os.File)
	if !ok {
		return false
	}
	info, err := f.Stat()
	return err == nil && info.Mode()&os.ModeCharDevice != 0
}

// APIDisabledReason is the refusal for the orchestrator-wide API kill switch,
// worded exactly as cdx/clx word it.
const APIDisabledReason = "Auth API disabled by administrator."

// LaunchRefusal maps an orchestrator answer that must refuse a launch to the
// operator-facing text: engine_disabled by scope (fleet master switch or host
// removal), the API kill switch, and — when the signed config says the engine
// is switched off fleet-wide — any failure that is not a server answer, so an
// outage can never route around the switch. Other errors return nil and keep
// their existing handling.
func LaunchRefusal(engine string, cfg *config.Config, err error) error {
	if err == nil {
		return nil
	}
	if scope, disabled := orchestrator.EngineDisabledScope(err); disabled {
		return errors.New(config.EngineDisabledMessage(engine, scope))
	}
	var httpErr *orchestrator.HTTPError
	answered := errors.As(err, &httpErr)
	if answered && strings.EqualFold(strings.TrimSpace(httpErr.Code), "api_disabled") {
		return errors.New(APIDisabledReason)
	}
	if cfg.EngineSuspended(engine) && unanswered(err, httpErr) {
		return errors.New(config.FleetDisabledMessage(engine))
	}
	return nil
}

// unanswered reports a failure that carries no authoritative server answer: a
// transport error, a timeout, or a 5xx. Policy answers (4xx, including the
// insecure-approval outcomes) are answers and keep their own wording.
func unanswered(err error, httpErr *orchestrator.HTTPError) bool {
	if httpErr != nil {
		return httpErr.StatusCode >= http.StatusInternalServerError
	}
	var urlErr *url.Error
	return errors.As(err, &urlErr) || errors.Is(err, context.DeadlineExceeded)
}

// ReconcileEngineDrift forces background maintenance past its cooldown when
// the server's engine set differs from the baked one (cdx parity), so an engine
// an operator enabled or disabled is provisioned on this launch rather than on
// the next scheduled tick.
//
// It is called only after /auth answered for the engine, which the server
// refuses while the engine is switched off fleet-wide: a signed config that
// still says suspended is therefore stale (the switch is back on) and also
// refreshes now.
func ReconcileEngineDrift(core StartupAuthCore, cfg *config.Config, host *StartupHost, client *orchestrator.Client) bool {
	if cfg == nil || !EngineDrift(core.Engine(), cfg, host) {
		return false
	}
	if err := core.RequestMaintenanceNow(core.Engine(), cfg.SourcePath()); err != nil {
		Warn(client, "engine-change maintenance request deferred", err)
		return false
	}
	return true
}

// EngineDrift reports a signed config that disagrees with the server's host
// block: suspended locally, another engine set, or another fleet switch list.
func EngineDrift(engine string, cfg *config.Config, host *StartupHost) bool {
	if cfg.EngineSuspended(engine) {
		return true
	}
	if host == nil {
		return false
	}
	remote := host.EnginesList
	if len(remote) == 0 && host.Engines != "" {
		remote = strings.Split(host.Engines, ",")
	}
	if len(remote) > 0 && config.EngineDrift(config.EnabledEngines(cfg.Host, engine), remote) {
		return true
	}
	return host.FleetDisabledEngines != nil && config.SuspensionDrift(cfg.Host.FleetDisabledEngines, host.FleetDisabledEngines)
}
