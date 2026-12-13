package lifecycle

import (
	"log/slog"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchphase"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

var requestMaintenanceNow = maintenance.RequestNow

// suspensionCore is what Codex brings to the shared suspension phase
// (internal/launchphase).
type suspensionCore struct{}

func (suspensionCore) Engine() string            { return config.EngineCodex }
func (suspensionCore) StateDir() (string, error) { return codex.CodexHome() }
func (suspensionCore) RequestMaintenanceNow(engine, configPath string) error {
	return requestMaintenanceNow(engine, configPath)
}

// suspensionAnswer adapts the typed /auth answer to the phase's input.
func suspensionAnswer(auth *orchestrator.AuthRetrieveResponse) *launchphase.Answer {
	if auth == nil {
		return nil
	}
	answer := &launchphase.Answer{Status: auth.Status}
	if h := auth.Host; h != nil {
		answer.Host = &launchphase.Host{Engines: h.Engines, EnginesList: h.EnginesList, FleetDisabledEngines: h.FleetDisabledEngines}
	}
	return answer
}

// reconcileEngineDrift forces background maintenance now when the server's
// view of this host's engines differs from the signed config
// (launchphase.ReconcileEngineDrift).
func reconcileEngineDrift(cfg *config.Config, auth *orchestrator.AuthRetrieveResponse, logger *slog.Logger) bool {
	return launchphase.ReconcileEngineDrift(suspensionCore{}, cfg, suspensionAnswer(auth), logger)
}

func engineDriftReason(cfg *config.Config, auth *orchestrator.AuthRetrieveResponse) string {
	return launchphase.EngineDriftReason(config.EngineCodex, cfg, suspensionAnswer(auth))
}

// serverAnsweredForEngine reports a positive /auth answer for this engine.
func serverAnsweredForEngine(auth *orchestrator.AuthRetrieveResponse) bool {
	return launchphase.ServerAnsweredForEngine(auth.Status)
}

// applyLocalSuspension keeps the signed config's fleet suspension in force
// whenever the server gave no authoritative answer
// (launchphase.LocalSuspension).
func applyLocalSuspension(cfg *config.Config, dec orchestrator.AuthDecision) orchestrator.AuthDecision {
	suspend, reason := launchphase.LocalSuspension(suspensionCore{}, cfg, dec.Status)
	if !suspend {
		return dec
	}
	dec.Allowed = false
	dec.LocalUsable = false
	dec.NeedsApprovalPoll = false
	dec.VerificationFailed = false
	dec.Status = orchestrator.AuthStatusSuspended
	dec.Reason = reason
	return dec
}
