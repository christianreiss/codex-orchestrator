// Package launchphase holds the launch phases cdx and clx run identically.
// Each persona keeps its own Run function and adapts its typed /auth answer
// and decision to the primitive inputs here; what a phase needs from the
// engine it asks through a small core interface, the way
// accountpool.Supervisor does.
package launchphase

import (
	"log/slog"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/wire"
)

// SuspensionCore is what the suspension phase needs from an engine.
type SuspensionCore interface {
	Engine() string
	// StateDir is where the engine keeps its fleet suspension observation.
	StateDir() (string, error)
	// RequestMaintenanceNow forces background maintenance past its cooldown
	// (the persona's replaceable seam, read at call time).
	RequestMaintenanceNow(engine, configPath string) error
}

// Answer is the part of a launch's /auth answer the suspension phase reads.
type Answer struct {
	Status string
	// Host is nil when the answer carried no host block.
	Host *Host
}

// Host is the host block of an /auth answer.
type Host struct {
	Engines     string
	EnginesList []string
	// FleetDisabledEngines is nil on servers that do not report the switch.
	FleetDisabledEngines []string
}

// ReconcileEngineDrift forces background maintenance past its cooldown when
// the server's view of this host's engines differs from the locally baked
// one, so an operator's change lands on this launch rather than after the next
// scheduled tick. Three changes count: the host engine assignment (provision
// or remove a peer), the fleet suspension list, and — the re-enable path —
// a signed config that still says this engine is suspended while the server
// just answered for it. The coordinator rewrites the local config, which
// clears the drift.
func ReconcileEngineDrift(core SuspensionCore, cfg *config.Config, auth *Answer, logger *slog.Logger) bool {
	if cfg == nil || auth == nil {
		return false
	}
	reason := EngineDriftReason(core.Engine(), cfg, auth)
	if reason == "" {
		return false
	}
	if err := core.RequestMaintenanceNow(core.Engine(), cfg.SourcePath()); err != nil {
		logger.Debug("engine-change maintenance request deferred", "err", err)
		return false
	}
	logger.Info(reason + "; provisioning in background")
	return true
}

// EngineDriftReason names the drift between the signed config and the
// answer, or "" when there is none.
func EngineDriftReason(engine string, cfg *config.Config, auth *Answer) string {
	if cfg.EngineSuspended(engine) && ServerAnsweredForEngine(auth.Status) {
		return "fleet engine switch turned back on"
	}
	if auth.Status == wire.AuthStatusSuspended && !cfg.EngineSuspended(engine) {
		return "fleet engine switch turned off"
	}
	// A host-scope refusal carries no host block, so the engine-set check
	// below cannot see that this engine left the host. Without this the
	// retirement (config, persona links, the new engine's link) waited for
	// the nightly tick or a manual update.
	if auth.Status == wire.AuthStatusDisabled {
		return "engine removed from this host"
	}
	if auth.Host == nil {
		return ""
	}
	remote := auth.Host.EnginesList
	if len(remote) == 0 {
		remote = strings.Split(auth.Host.Engines, ",")
	}
	if config.EngineDrift(config.EnabledEngines(cfg.Host, engine), remote) {
		return "host engine set changed (" + strings.Join(remote, ",") + ")"
	}
	// Nil means a server that does not report the switch; it proves nothing.
	if auth.Host.FleetDisabledEngines != nil && config.SuspensionDrift(cfg.Host.FleetDisabledEngines, auth.Host.FleetDisabledEngines) {
		return "fleet engine switch changed"
	}
	return ""
}

// ServerAnsweredForEngine reports a positive /auth answer for this engine.
// The server refuses a fleet-disabled engine with 403 engine_disabled, so any
// of these statuses proves the switch is on again.
func ServerAnsweredForEngine(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "valid", "current", "ok", "unchanged", "updated", "outdated", "missing", "upload_required":
		return true
	}
	return false
}

// RecordSuspensionObservation keeps a fleet refusal independently of the
// signed config, which only background maintenance renews. A positive answer
// clears it.
func RecordSuspensionObservation(core SuspensionCore, cfg *config.Config, auth *Answer) error {
	if auth == nil {
		return nil
	}
	suspended := auth.Status == wire.AuthStatusSuspended
	if !suspended && !ServerAnsweredForEngine(auth.Status) {
		return nil
	}
	dir, err := core.StateDir()
	if err != nil {
		return err
	}
	return config.RecordSuspension(cfg, dir, suspended)
}

// ObservedSuspension reports a recorded fleet refusal.
func ObservedSuspension(core SuspensionCore, cfg *config.Config) (bool, error) {
	dir, err := core.StateDir()
	if err != nil {
		return false, err
	}
	return config.SuspensionRecorded(cfg, dir)
}

// LocalSuspension keeps the signed config's fleet suspension in force
// whenever the server gave no authoritative answer (outage, server error):
// cached credentials must never become a way around the master switch. It
// reports whether the decision with the given status must become a
// suspension, and the reason to give. A positive server answer leaves the
// decision alone — ReconcileEngineDrift then refreshes the stale signed
// config — and every refusal already refuses.
func LocalSuspension(core SuspensionCore, cfg *config.Config, status string) (suspend bool, reason string) {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "offline", "error", "":
	default:
		return false, ""
	}
	observed, err := ObservedSuspension(core, cfg)
	if !cfg.EngineSuspended(core.Engine()) && !observed && err == nil {
		return false, ""
	}
	if err != nil {
		return true, "Cannot read fleet suspension observation: " + err.Error()
	}
	return true, config.FleetDisabledMessage(core.Engine())
}
