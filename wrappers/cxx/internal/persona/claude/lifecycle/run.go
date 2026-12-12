// Package lifecycle orchestrates the startup sequence for a single `clx run`:
// FQDN guard → lock → bundle (auth + agents + settings in one POST) → decide
// → boot screen → pre-exec → Claude → post-exec auth upload → exit footer.
package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchcard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchupdate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/modelpolicy"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/term"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentbus"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claudequota"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/memoryrouting"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/observability/tracing"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/summary"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rtk"
)

type Options struct {
	QuotaChoiceReset bool

	Config       *config.Config
	ExtraArgs    []string
	SkipAuthSync bool
	SkipBoot     bool
	Minimal      bool
	Headless     bool
	// Resumed labels an interactive resume distinctly in the portal timeline.
	Resumed             bool
	AllowConcurrentSync bool
	// SyncOnly performs the managed-content half of a run and stops: bootstrap,
	// skills, collections, then the same auth gate an
	// interactive run applies — but no PreExec, no portal session, no Claude.
	// This is what `clx sync`, the post-update pass, and the cron tick use to
	// converge fleet-managed content without launching an engine.
	SyncOnly bool
	// SkipCredentialExchange runs the managed-content half of the bundle with
	// no credential traffic in either direction: no local credentials.json is
	// read or offered as a candidate, no digest is advertised, and an auth
	// block the server sends anyway is ignored rather than written. The
	// unattended cron tick sets it because it already preserves an unsent
	// local login through the ungated `/auth` store call, so a second, gated
	// credential round-trip buys nothing — and on an insecure host with a
	// closed approval window it costs everything: the tick is refused, and
	// CLAUDE.md, settings, collections and skills stop converging on exactly
	// the hosts that most need them. Nobody is sitting at that host to answer
	// the approval it would open. Because the trust-loss teardown below is
	// likewise credential-scoped, a content-only pass never strips managed
	// settings, collections or skills: a tick that was told nothing about
	// credentials has learned nothing that would justify removing content.
	// Explicit `clx sync` is a human asking for a credential sync and does
	// not set it.
	SkipCredentialExchange bool
	WrapperVersion         string
	Logger                 *slog.Logger
	// DangerouslySkipPermissions mirrors --dangerously-skip-permissions for
	// this run only: it lights the boot-screen warning badge. The flag itself
	// already rides ExtraArgs straight through to the upstream `claude`
	// binary; this field exists purely for the UX warning.
	DangerouslySkipPermissions bool
}

// localProbe binds the claude package freshness/validity helpers to the
// engine-neutral LocalAuthProbe consumed by orchestrator.Decide.
var localProbe = orchestrator.LocalAuthProbe{
	IsValid: claude.IsValidLocalAuth,
	IsFresh: claude.IsFresh,
}

const authLoginRequiredReason = "Claude authentication required; run `clx auth login` interactively."

var errAuthRecoveryNonInteractive = errors.New(authLoginRequiredReason)
var errAuthRecoveryDeclined = errors.New("Claude authentication was not refreshed; run `clx auth login` when ready.")
var lifecycleIsTerminal = term.IsTerminal

// promptIn is the recovery prompt's input; tests replace it.
var promptIn io.Reader = os.Stdin
var requestBackgroundMaintenance = maintenance.Request

type presentedError struct{ err error }

func (e *presentedError) Error() string { return e.err.Error() }
func (e *presentedError) Unwrap() error { return e.err }

func ErrorWasPresented(err error) bool {
	var target *presentedError
	return errors.As(err, &target)
}

func markPresented(err error, opts Options) error {
	if err != nil && !opts.SkipBoot {
		return &presentedError{err: err}
	}
	return err
}

func portalInvocationKind(headless bool) string {
	if headless {
		return "execute"
	}
	return "interactive"
}

func portalExit(exitCode int, runErr error) (string, string) {
	if exitCode == 0 && runErr == nil {
		return "completed", "Agent completed"
	}
	return "failed", fmt.Sprintf("Agent exited with code %d", exitCode)
}

func Run(ctx context.Context, opts Options) (exitCode int, retErr error) {
	// SkipAuthSync is the only thing that turns a sync-only pass into a silent
	// no-op that still reports success. Refuse the combination outright rather
	// than let a caller believe content was written.
	if opts.SyncOnly && opts.SkipAuthSync {
		return 2, errors.New("sync-only lifecycle cannot skip the managed sync")
	}

	cfg := opts.Config
	commStats := communicator.NewLifecycleStats(cfg.Orchestrator.BaseURL)
	var launchInfo ui.LaunchInfo
	var daemonStatus agentbus.HostDaemonStatus
	if communicator.StrictCache(cfg) && !opts.SyncOnly && (opts.SkipAuthSync || opts.SkipCredentialExchange) {
		return 1, errors.New("cache protocol 2 requires fresh content and auth confirmation before a new launch")
	}
	ctx = communicator.WithSyncConfig(ctx, cfg)
	if opts.SyncOnly {
		// An explicit sync converges content now; it never trusts a primed scope.
		ctx = communicator.WithExplicitContent(ctx)
	}
	if opts.QuotaChoiceReset && !opts.SyncOnly {
		if err := quotaadvice.Reset(cfg.Orchestrator.BaseURL); err != nil {
			return 1, fmt.Errorf("reset daily quota choice: %w", err)
		}
		opts.QuotaChoiceReset = false
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}

	// Optional tracing, off unless CXX_OTEL_TRACES_ENABLED is set. Scoped to a
	// lifecycle so `clx cron`, `clx update` and friends pay nothing. Registered
	// first so its defers unwind last: the run span closes after the auth
	// session, and the flush happens after that. Neither defer touches exitCode
	// or retErr — they only read the settled values.
	stopTracing := tracing.Init(ctx, tracing.Options{
		Engine:  "claude",
		Version: currentWrapperVersion(opts, cfg),
		Logger:  logger,
	})
	defer stopTracing()
	ctx, runSpan := tracing.Start(ctx, "cxx.lifecycle.run",
		tracing.String("wrapper.engine", "claude"),
		tracing.Bool("wrapper.headless", opts.Headless),
		tracing.Bool("wrapper.minimal", opts.Minimal),
		tracing.Bool("wrapper.resumed", opts.Resumed),
	)
	defer func() {
		runSpan.SetInt("wrapper.exit_code", exitCode)
		runSpan.Fail(retErr)
		runSpan.End()
	}()

	// Refuse a cloned or mis-deployed host before acquiring a run lock or
	// making any orchestrator request. PreExec repeats this immediately before
	// spawning Claude as defense-in-depth.
	if err := claude.GuardFQDN(cfg); err != nil {
		return 1, err
	}

	if !opts.SyncOnly {
		if _, err := claude.FindCLI(); err != nil {
			return 127, fmt.Errorf("Claude CLI unavailable: %w; %s", err, claude.MissingCLIHint())
		}
	}

	// Every lifecycle holds a shared auth lease without serializing interactive
	// sessions. An insecure invocation records purge intent; whichever process
	// proves it is the last active lease holder performs the purge, regardless of
	// owner/secondary exit order.
	authSession, sessionErr := claude.StartAuthSession(!cfg.Host.Secure)
	if sessionErr != nil {
		return 1, fmt.Errorf("start Claude auth session: %w", sessionErr)
	}
	defer func() {
		purged, cleanupErr := authSession.CloseAndPurgeIfLast()
		if cleanupErr != nil {
			exitCode = 1
			retErr = errors.Join(retErr, fmt.Errorf("finalize Claude auth session: %w", cleanupErr))
			return
		}
		if purged {
			logger.Debug("purged insecure Claude credentials after last active session")
		}
	}()

	if !opts.SyncOnly {
		if err := requestBackgroundMaintenance(config.EngineClaude, cfg.SourcePath()); err != nil {
			logger.Debug("background maintenance request skipped", "err", err)
		}
	}

	concurrent := false
	lock, err := ipc.Acquire("clx")
	if err != nil {
		if !errors.Is(err, ipc.ErrHeld) {
			return 1, err
		}
		if communicator.SyncManaged(cfg.Orchestrator.BaseURL) {
			// The communicator serializes finite sync work while native sessions continue.
		} else if opts.AllowConcurrentSync {
			ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, "session", "another session is active; concurrent sync explicitly enabled")
		} else {
			concurrent = true
			ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, "session", "another session is active; managed content sync paused; auth freshness remains active")
		}
	} else {
		defer lock.Release()
	}
	runSpan.SetBool("wrapper.concurrent", concurrent)

	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		CABundlePath:  caBundlePath(cfg),
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		Logger:        logger,
	})
	if err != nil {
		return 1, err
	}

	authPath, _ := claude.AuthPath()
	client.Pool = accountpool.Load("claude", authPath, client.BaseURL)
	restoreInitialAccountEnv := client.Pool.ActivateEnvironment()
	defer restoreInitialAccountEnv()
	// accountLeased marks a launch that holds a provider lease; only such a
	// launch supervises live account switches.
	accountLeased := false

	var (
		authResp         *orchestrator.AuthRetrieveResponse
		authErr          error
		authSynced       bool
		agentsSync       summary.ResourceSync
		configSync       summary.ResourceSync
		nativeSkillsSync summary.ResourceSync
		skillsSync       summary.ResourceSync
		fleetSessions    *orchestrator.FleetSessions
		dec              orchestrator.AuthDecision
	)

	// syncBundle runs one /sync/bootstrap exchange behind a progress line; the
	// line is gone before anything else (approval box, login, boot card) draws.
	syncBundle := func() {
		progress := startProgress(ctx, opts, logger, ui.TopicSync, "syncing with orchestrator")
		defer progress.Clear()
		authResp, authErr, authSynced, agentsSync, configSync, nativeSkillsSync, fleetSessions = bootstrapWithProgress(ctx, client, logger, concurrent, authPath, !opts.SkipCredentialExchange, progress, opts.ExtraArgs)
	}

	if !opts.SkipAuthSync {
		syncBundle()
		// A content-only pass leaves the decision at its zero value on purpose:
		// there is no auth response to judge, and no host-secure state came back
		// to persist — the signed config remains its source. Every branch that
		// reads `dec` below carries the same `!opts.SkipCredentialExchange`
		// guard, so `git grep` for that identifier returns the full blast radius
		// of this mode rather than the accident of what a zero AuthDecision
		// happens to mean today.
		if !opts.SkipCredentialExchange {
			if err := updateAuthSessionSecurity(authSession, authResp); err != nil {
				return 1, fmt.Errorf("persist API host security state: %w", err)
			}
			dec = decideAuth(authResp, authErr, authPath, cfg.Host.Secure)
		}

		if !opts.SkipCredentialExchange && dec.NeedsApprovalPoll {
			if opts.Headless {
				dec.Allowed = false
				dec.Reason = "Insecure host approval is required; open Admin → Host Detail, then retry."
			} else {
				logger.Warn("auth status insecure; opening approval-pending box")
				resolved, perr := ui.PollApproval(ctx, client, 5*time.Second, opts.Minimal)
				if perr != nil && !errors.Is(perr, context.Canceled) {
					logger.Warn("approval poll failed", "err", perr)
				}
				if resolved {
					syncBundle()
					if err := updateAuthSessionSecurity(authSession, authResp); err != nil {
						return 1, fmt.Errorf("persist API host security state: %w", err)
					}
					dec = decideAuth(authResp, authErr, authPath, cfg.Host.Secure)
				}
			}
		}

		var authCandidateErr error
		if !opts.SkipCredentialExchange && !concurrent && dec.Allowed && (dec.Status == "missing" || dec.Status == "upload_required") {
			if snap, rerr := claude.ReadAuthForUploadSnapshot(); rerr == nil && len(snap.Upload) > 0 {
				progress := startProgress(ctx, opts, logger, ui.TopicUpload, "uploading local credentials")
				err := pushAuthCandidate(ctx, client, snap, logger, authSession)
				if err != nil {
					progress.Fail("local credentials were not uploaded")
				} else {
					progress.Done("local credentials uploaded")
				}
				if err != nil {
					if errors.Is(err, claude.ErrAuthUploadBlockedByLogout) {
						logger.Debug("auth-candidate upload cancelled by explicit logout")
						dec = decideAuth(authResp, authErr, authPath, cfg.Host.Secure)
					} else {
						authCandidateErr = err
						logger.Warn("auth-candidate upload failed", "err", err)
					}
					if orchestrator.IsUnsafeRunnerUpdatedAuthError(err) {
						dec.Allowed = false
						dec.Status = "invalid"
						dec.Reason = "Runner returned unusable rotated Claude credentials; refusing the pre-refresh local token."
					} else if orchestrator.IsDefinitiveAuthCandidateRejection(err) {
						dec.Allowed = false
						dec.Status = "credential_rejected"
						dec.Reason = "Local Claude credentials were definitively rejected by live verification."
					}
				} else {
					syncBundle()
					if err := updateAuthSessionSecurity(authSession, authResp); err != nil {
						return 1, fmt.Errorf("persist API host security state: %w", err)
					}
					dec = decideAuth(authResp, authErr, authPath, cfg.Host.Secure)
				}
			} else if rerr != nil {
				authCandidateErr = rerr
			}
		}

		if !opts.SyncOnly && !opts.SkipAuthSync && !opts.SkipCredentialExchange && authResp != nil && authResp.AccountPool && authErr == nil && !dec.NeedsApprovalPoll && dec.Status != orchestrator.AuthStatusDisabled && dec.Status != orchestrator.AuthStatusSuspended && dec.Status != "insecure" && dec.Status != "denied" {
			logoutHold, logoutErr := claude.LogoutIntentActive()
			if logoutErr != nil {
				return 1, logoutErr
			}
			if logoutHold {
				return 1, errors.New("Claude is explicitly logged out; run clx auth login")
			}
			snapshot, err := claude.ReadAuthForRetrieveSnapshot()
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return 1, err
			}
			active, err := claude.HasActiveAuthChild()
			if err != nil {
				return 1, err
			}
			settled := serverSettledLocalLogin(authResp, authCandidateErr)
			stopAccount, lease, poolErr := client.Pool.StartWithCredentialCheck(ctx, client, active, func(raw json.RawMessage, digest string, switching bool) (bool, error) {
				// The leased head replaces the native file. A login the server
				// neither holds nor refused exists only here: keep it and fail,
				// as a live switch does for an unconfirmed flush.
				if !settled && snapshot.HoldsUnconfirmedLoginOtherThan(raw) {
					return false, uploadPendingError(authCandidateErr)
				}
				// The local binding may agree with the lease even when bootstrap
				// identified the native file as another account's login.
				requireIdle := switching || (authResp.PresentedOtherAccount() && !claude.SameCredentialPair(snapshot.Raw, raw))
				return claude.WriteAssignedAccountIfCurrent(raw, digest, snapshot.Generation, requireIdle)
			}, func(raw json.RawMessage, digest string) (bool, error) {
				if !snapshot.Usable || !claude.SameCredentialPair(snapshot.Raw, raw) {
					return false, nil
				}
				// Fence the pre-acquire comparison against a concurrent login,
				// rotation or logout. Only generation metadata is acknowledged.
				confirmed, err := claude.AcknowledgeAuthGeneration(ctx, snapshot.Generation, digest)
				if !confirmed && err == nil {
					err = errors.New("could not confirm the native credential generation after account assignment; retry the launch")
				}
				return confirmed, err
			})
			if poolErr != nil {
				agentportal.RecordAccountRefusal(poolErr)
				return 1, fmt.Errorf("assign provider account: %w", poolErr)
			}
			defer stopAccount()
			if lease != nil {
				accountLeased = true
				authCandidateErr = nil
				restoreAccountEnv := client.Pool.ActivateEnvironment()
				defer restoreAccountEnv()
				authResp, authErr = client.AuthAfterAssignment(ctx, authResp, lease)
				dec = decideAuth(authResp, authErr, authPath, cfg.Host.Secure)
				launchInfo.Account = lease.AccountLabel
			}
		}

		// A signed config that says this engine is switched off fleet-wide stays
		// in force until the server positively answers otherwise: an outage
		// must not turn cached credentials into a way around the switch. It is
		// applied before recovery so a suspended engine never prompts a login.
		if !opts.SkipCredentialExchange {
			if err := recordSuspensionObservation(cfg, authResp); err != nil {
				return 1, fmt.Errorf("persist fleet suspension observation: %w", err)
			}
			dec = applyLocalSuspension(cfg, dec)
		}
		if !opts.SkipCredentialExchange && needsInteractiveAuthRecovery(dec, authCandidateErr, localAuthFresh(authPath, cfg.Host.Secure)) {
			reason := safeLifecycleText(recoveryReason(dec, authCandidateErr), opts.Minimal)
			if opts.Headless {
				dec.Allowed = false
				dec.Reason = authLoginRequiredReason
			} else if err := recoverClaudeAuth(ctx, cfg, client, logger, reason, authSession, expectedLoginAccount(client, authResp)); err != nil {
				logger.Warn("interactive Claude auth recovery failed", "err", err)
				dec.Allowed = false
				dec.Reason = err.Error()
			} else {
				syncBundle()
				if err := updateAuthSessionSecurity(authSession, authResp); err != nil {
					return 1, fmt.Errorf("persist API host security state: %w", err)
				}
				dec = decideAuth(authResp, authErr, authPath, cfg.Host.Secure)
			}
		}

		// An engine-set change skips the maintenance cooldown so the peer is
		// provisioned (or removed) on this launch.
		if !opts.SyncOnly {
			reconcileEngineDrift(cfg, authResp, logger)
		}

		// Routine binary and peer maintenance belongs to the background tick.
		// Foreground launches retain only local onboarding required by Claude.
		// A content-only tick is the only thing that visits an idle host, and
		// onboarding state is a local flag with no credential traffic — keep it
		// converging there. HasUsableAuth() is what makes that honest.
		if (dec.Allowed || opts.SkipCredentialExchange) && !concurrent && !communicator.SyncManaged(client.BaseURL) && claude.HasUsableAuth() {
			ensureOnboardingState(logger)
		}

		// The native bundle already checks and applies the complete skill set.
		// Only older servers that omit it need a separate fingerprint request.
		// Preserve native write failures.
		if !concurrent {
			skillsSync = nativeSkillsSync
			if !nativeSkillsSync.Checked {
				skillsSync = combineOptionalResourceSync(syncSkills(ctx, client, logger), nativeSkillsSync)
			}
		}
	}

	// A managed launch without a provider lease still gets a session marker
	// and a hook gate (cxx 0.9.222): a forced account boundary then holds it
	// like every leased session of the scope, and it can join the pool later
	// and execute the scope's switches itself.
	leaseless := false
	if !accountLeased && !opts.SyncOnly {
		cleanupLeaseless := client.Pool.StartLeaseless()
		defer cleanupLeaseless()
		restoreLeaselessEnv := client.Pool.ActivateEnvironment()
		defer restoreLeaselessEnv()
		leaseless = client.Pool.GateDir() != ""
	}

	if communicator.StrictCache(cfg) && !opts.SyncOnly {
		if err := errors.Join(authErr, agentsSync.Err, configSync.Err, skillsSync.Err); err != nil {
			return 1, launchupdate.CacheFailure(ctx, err)
		}
		if concurrent || authResp == nil || strings.EqualFold(dec.Status, "offline") {
			return 1, errors.New("new launch requires fresh server confirmation; cached credentials cannot authorize it")
		}
	}
	if concurrent {
		dec = orchestrator.ApplyConcurrent(dec, authPath, localProbe)
	}
	if dec.Allowed && !claude.IsValidLocalAuth(authPath) {
		dec.Allowed = false
		dec.Reason = authLoginRequiredReason
	}

	// Build the boot-screen state once: even when SkipBoot suppresses the
	// rendered screen we still want the derived QuotaWarn text so headless
	// callers (cron, --execute) see the warning on stderr.
	state := summary.Build(ctx, summary.Inputs{
		SkipLoginExpiry:   opts.SkipCredentialExchange,
		LoginAccount:      expectedLoginAccount(client, authResp).SignInHint(),
		AuthPath:          authPath,
		Config:            cfg,
		WrapperVersion:    currentWrapperVersion(opts, cfg),
		SkipVersionProbe:  opts.SkipBoot,
		Auth:              authResp,
		AuthErr:           authErr,
		Concurrent:        concurrent,
		ConcurrentNote:    concurrentNote(concurrent, dec),
		SkillsSync:        skillsSync,
		ConfigSync:        combineResourceSync(agentsSync, configSync),
		AuthSynced:        authSynced,
		LaunchArgs:        opts.ExtraArgs,
		BypassPermissions: opts.DangerouslySkipPermissions,
		Sessions:          buildSessionCounts(fleetSessions),
	})
	if !dec.Allowed && dec.Reason != "" {
		state.ResultLabel = dec.Reason
		state.ResultTone = ui.ToneFail
	}
	if dec.Allowed && strings.EqualFold(dec.Status, "offline") {
		state.ResultLabel = dec.Reason
		if strings.TrimSpace(state.ResultLabel) == "" {
			state.ResultLabel = "API offline; using cached credentials."
		}
		state.ResultTone = ui.ToneWarn
		markOfflineHealth(state.Dots)
	} else if dec.Allowed && concurrent && state.ResultTone != ui.ToneFail {
		state.ResultLabel = "Managed content sync paused; auth freshness remains active."
	}
	// The boot screen is rendered once, after any quota question, so a
	// provider switch never leaves a stale clx card above the new session.
	// This matches the cdx ordering.
	bootPrinted := false
	printBoot := func() {
		if bootPrinted {
			return
		}
		bootPrinted = true
		if !opts.SkipBoot {
			state.Launch = launchInfo
			launchcard.AddDaemon(&state.Launch, daemonStatus)
			if !opts.SyncOnly {
				launchcard.AddCommunicator(&state.Launch, commStats)
			}
			if opts.Minimal {
				ui.PrintMinimalScreen(updateprogress.Output(ctx, os.Stderr), state)
			} else {
				state.Animate = true
				ui.PrintBootScreen(updateprogress.Output(ctx, os.Stderr), state)
			}
			if launchcard.Verbose(ctx, logger) {
				launchcard.PrintVerbose(updateprogress.Output(ctx, os.Stderr), footerCaps(ui.DetectCaps(themeFromConfig(cfg)), opts.Minimal), "clx", daemonStatus, commStats)
			}
		} else if state.QuotaWarn != "" {
			// Suppressed startup screens still need advisory usage in cron/CI logs.
			ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, ui.TopicQuota, state.QuotaWarn)
			logger.Warn("quota approaching limit", "warn", state.QuotaWarn)
		}
		if opts.SkipBoot && state.LoginWarning != "" {
			ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, ui.TopicAuth, state.LoginWarning)
		}
	}

	if !opts.SkipAuthSync && !opts.SkipCredentialExchange && !dec.Allowed {
		printBoot()
		// On an explicit server refusal (not a transient outage), surgically
		// remove fleet-managed settings keys + collection files so a host that
		// lost trust no longer carries fleet hooks/permissions/subagents. We
		// never strip on "offline" — that would wipe a fleet during an outage.
		if !concurrent {
			switch dec.Status {
			case "disabled", "invalid", "insecure-denied":
				cleanupErr := errors.Join(
					stripManagedSettings(logger),
					stripClaudeCollections(logger),
					stripClaudeSkills(logger),
					stripMemoryRouting(authPath),
				)
				if cleanupErr != nil {
					logger.Warn("managed trust-loss cleanup incomplete; ownership retained for retry", "err", cleanupErr)
					return 1, fmt.Errorf("managed cleanup incomplete after launch refusal: %w", cleanupErr)
				}
			}
		}
		return 1, markPresented(fmt.Errorf("launch refused: %s", dec.Reason), opts)
	}

	if !concurrent && !opts.SkipAuthSync && !strings.EqualFold(dec.Status, "offline") {
		daemonStatus = agentbus.ReconcileConfiguredHostDaemonStatus(cfg)
		if opts.SkipBoot && daemonStatus.Problem != "" {
			ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, "daemon", daemonStatus.Problem)
		}
	}

	// A sync-only pass has now done everything asked of it: the boot screen is
	// rendered above and the trust gate has had its say. Stop before the portal
	// session and PreExec so a sync never opens a phantom session row.
	if opts.SyncOnly {
		printBoot()
		// Cached auth permits an interactive launch, but it does not prove a
		// successful sync. Cron and explicit sync callers need a retryable
		// failure when content was skipped or could not be applied.
		if concurrent {
			return 1, errors.New("managed sync paused by an active session; retry when it finishes or use --allow-concurrent-sync")
		}
		if err := errors.Join(authErr, agentsSync.Err, configSync.Err, skillsSync.Err); err != nil {
			return 1, fmt.Errorf("managed sync incomplete: %w", err)
		}
		if !opts.SkipCredentialExchange && strings.EqualFold(dec.Status, "offline") {
			return 1, errors.New("managed sync incomplete: API offline; cached credentials do not confirm content is current")
		}
		if err := rtk.Sync(ctx, cfg); err != nil {
			return 1, fmt.Errorf("RTK sync unavailable: %w", err)
		}
		return 0, nil
	}

	if authResp != nil && !opts.SyncOnly {
		if authResp.QuotaUnlimited && authResp.QuotaAdvice != nil {
			authResp.QuotaAdvice.Settings.Mode = "off"
		}
		if stop, code, err := quotaadvice.BeforeStart(ctx, cfg, authResp.QuotaAdvice, opts.ExtraArgs, opts.Headless, opts.QuotaChoiceReset); stop {
			return code, err
		}
	}

	before := snapshotAuthGeneration()

	upstreamSessionID := ""
	if opts.Resumed {
		upstreamSessionID = agentportal.ExplicitResumeSessionID(opts.ExtraArgs)
	}
	connection, connectionErr := agentportal.StartConnection(ctx, cfg, agentportal.StartInput{
		NativeArgs:        opts.ExtraArgs,
		Engine:            config.EngineClaude,
		InvocationKind:    portalInvocationKind(opts.Headless),
		Resumed:           opts.Resumed,
		UpstreamSessionID: upstreamSessionID,
	})
	identity, identityErr := connection.RequireIdentity(ctx, cfg)
	if identityErr != nil {
		_ = connection.Close("failed", "Launch identity could not be confirmed")
		state.ResultLabel, state.ResultTone = identityErr.Error(), ui.ToneFail
		printBoot()
		return 1, markPresented(identityErr, opts)
	}
	// The card names the confirmed session and the model the fleet policy
	// will actually launch, so the final rewrite stays quiet.
	launchInfo.Session = identity.Name
	if !opts.SkipBoot {
		if from, to := claude.PolicyPreview(cfg, opts.ExtraArgs); from != "" {
			state.Model, launchInfo.PolicyFrom = to, from
			modelpolicy.MarkAnnounced()
		}
	}
	printBoot()
	if connectionErr != nil {
		logger.Warn("agent connection unavailable; continuing local session", "err", connectionErr)
	}
	portalClosed := false
	closePortal := func(status, summaryText string) {
		if portalClosed {
			return
		}
		portalClosed = true
		if err := connection.Close(status, summaryText); err != nil {
			logger.Warn("agent connection finalization failed", "err", err)
		}
	}
	if connection != nil {
		ctx = connection.Context()
		defer func() {
			status, summaryText := portalExit(exitCode, retErr)
			closePortal(status, summaryText)
		}()
	}

	started := time.Now()
	launchArgs := guardRootPermissionMode(opts.ExtraArgs, logger)
	launchArgs, identityErr = agentportal.AppendIdentityArgs(config.EngineClaude, launchArgs, identity)
	if identityErr != nil {
		return 1, identityErr
	}
	// Claude gets the `cxx-agent` MCP server from the wrapper's own plugin on
	// every launch, not from the managed user-scope config: only a
	// plugin-provided server may be approved as a channel without the
	// development-channels confirmation, and two entries for one server would
	// duplicate every tool. Attended launches additionally get the receiver.
	if cfg.AgentMessaging.Enabled {
		attended := cfg.AgentMessaging.ReceiverEnabled && !opts.Headless &&
			term.IsTerminal(int(os.Stdin.Fd())) && term.IsTerminal(int(os.Stdout.Fd()))
		build := agentportal.ClaudeAgentArgs
		if attended {
			build = agentportal.ClaudeReceiverArgs
		}
		if pluginArgs, err := build(launchArgs); err != nil {
			logger.Warn("agent messaging plugin unavailable", "err", err, "receiver", attended)
		} else {
			launchArgs = pluginArgs
		}
	}
	// Upload mid-session native token rotations as they happen instead of
	// only at exit; see auth_watch.go for why the gap is dangerous.
	watchStarted := false
	authWatch := &restartableAuthWatch{start: func() func() {
		baseline := before
		// After a live switch the file holds the committed head of the new
		// account, not a rotation to upload. A restart starts from the current
		// generation when the server materialized exactly that file (an
		// unconfirmed one keeps the launch baseline and is uploaded).
		if watchStarted {
			if snap, err := claude.ReadAuthForRetrieveSnapshot(); err == nil && snap.Generation.Exists && snap.ServerDigest != "" {
				baseline = snap.Generation
			}
		}
		watchStarted = true
		return startMidSessionAuthUpload(ctx, client, logger, baseline, authSession)
	}}
	stopAuthWatch := authWatch.Stop
	stopAccountSwitch := func() {}
	if !opts.SkipAuthSync && dec.Allowed {
		authWatch.Start()
		// Live account switching (Claude): only for a launch holding a lease.
		if accountLeased {
			stopAccountSwitch = startAccountSwitcher(ctx, client, connection, authWatch, logger)
		} else if leaseless && !opts.SkipCredentialExchange {
			stopAccountSwitch = startLateJoin(ctx, client, connection, authWatch, logger)
		}
	}
	quotaadvice.ArmLaunch(ctx)
	// Banked resets of the account this session runs on: first read after two
	// minutes, then hourly (claudequota/banked.go).
	stopBankedResets := func() {}
	if !opts.SkipAuthSync && dec.Allowed {
		stopBankedResets = claudequota.StartBankedResetReader(ctx, client, logger)
	}
	exitCode, _, runErr := claude.RunCaptureWithAuthSession(ctx, cfg, launchArgs, authSession)
	stopBankedResets()
	stopAccountSwitch()
	stopAuthWatch()
	duration := time.Since(started)
	portalStatus, portalSummary := portalExit(exitCode, runErr)
	closePortal(portalStatus, portalSummary)

	authStatus, authTone := maybePostRunAuthUpload(client, logger, before, authSession)

	if authTone == ui.ToneFail {
		if exitCode == 0 {
			exitCode = 1
		}
		runErr = errors.Join(runErr, fmt.Errorf("Claude auth finalization failed: %s", authStatus))
	}

	if !opts.SkipBoot {
		caps := footerCaps(ui.DetectCaps(themeFromConfig(cfg)), opts.Minimal)
		fmt.Fprintln(updateprogress.Output(ctx, os.Stderr))
		footerExit := exitCode
		if runErr != nil && footerExit == 0 {
			footerExit = 1
		}
		ui.PrintExitFooter(updateprogress.Output(ctx, os.Stderr), caps, "clx", ui.ExitFooter{
			RunDuration:   duration,
			ExitCode:      footerExit,
			AuthStatus:    authStatus,
			AuthTone:      authTone,
			EngineName:    "claude",
			EngineVersion: claude.Version(ctx),
		})
		launchcard.PrintEnd(updateprogress.Output(ctx, os.Stderr), caps, "clx", commStats, launchcard.Verbose(ctx, logger))
	}

	return exitCode, runErr
}

func updateAuthSessionSecurity(session *claude.AuthSession, resp *orchestrator.AuthRetrieveResponse) error {
	return updateAuthSessionSecurityContext(context.Background(), session, resp)
}

func updateAuthSessionSecurityContext(ctx context.Context, session *claude.AuthSession, resp *orchestrator.AuthRetrieveResponse) error {
	if resp != nil && resp.Engine != "" && !strings.EqualFold(strings.TrimSpace(resp.Engine), "claude") {
		return errors.New("auth response belongs to another engine")
	}
	secure, known := resp.HostSecurity()
	if !known || session == nil {
		return nil
	}
	return session.SetPurgeOnLastExitContext(ctx, !secure)
}

func decideAuth(resp *orchestrator.AuthRetrieveResponse, authErr error, authPath string, secure bool) orchestrator.AuthDecision {
	dec := orchestrator.Decide(resp, authPath, secure, localProbe)
	var validation *orchestrator.HTTPError
	if errors.As(authErr, &validation) && validation.StatusCode == 422 {
		dec.Allowed = false
		dec.LocalUsable = false
		dec.Reason = "Managed configuration validation failed: " + validation.Error()
		return dec
	}
	logoutHold, logoutErr := claude.LogoutIntentActive()
	if logoutErr != nil {
		dec.Allowed = false
		dec.LocalUsable = false
		dec.Reason = "Cannot verify local Claude logout intent: " + logoutErr.Error()
		return dec
	}
	if logoutHold {
		dec.Allowed = false
		dec.LocalUsable = false
		dec.Reason = "Claude is explicitly logged out on this host; run `clx auth login` to authenticate again."
		return dec
	}
	if resp != nil && resp.CandidateCredentialRejected && !localMatchesVerifiedCanonical(resp, authPath) {
		dec.Allowed = false
		dec.LocalUsable = false
		dec.Status = "credential_rejected"
		dec.Reason = "Local Claude credentials were definitively rejected by live verification."
		return dec
	}
	if resp != nil && resp.CandidateRejectedDefinitive && !localMatchesVerifiedCanonical(resp, authPath) {
		dec.Allowed = false
		dec.LocalUsable = false
		dec.Status = "credential_rejected"
		dec.Reason = "Local Claude credentials were definitively rejected by live verification, and verified canonical repair was not applied."
		return dec
	}
	if orchestrator.IsUnsafeRunnerUpdatedAuthError(authErr) {
		dec.Allowed = false
		dec.LocalUsable = false
		dec.Reason = "The auth runner rotated credentials but the replacement is not safe to use yet; refusing to launch with the superseded local token. Retry after the runner is healthy."
		return dec
	}
	if failedCanonicalExplicitlyAllowsLocal(resp, authPath, secure) {
		// verification_state=failed names the selected server head, not a
		// different local candidate that the host just offered. A transient
		// runner/control-plane outage cannot turn that distinct runnable local
		// generation into a login prompt; keep it and retry the upload next run.
		dec.Allowed = true
		dec.LocalUsable = true
		dec.Reason = "Server canonical credentials failed verification; using distinct valid local credentials while upload retries."
		return dec
	}
	if resp != nil && strings.EqualFold(strings.TrimSpace(resp.VerificationState), "failed") {
		// A transport error cannot erase an authoritative failed-head verdict.
		// The explicit distinct-candidate proof above is the only local fallback.
		dec.Allowed = false
		dec.LocalUsable = false
		return dec
	}
	if authErr != nil && localAuthFresh(authPath, secure) &&
		(errors.Is(authErr, claude.ErrUnusableServerAuth) || isRetryableAuthSyncFailure(authErr)) {
		// A broken canonical envelope or temporary control-plane failure must not
		// strand a locally runnable Claude login. Keep that exact local generation
		// and retry fleet convergence after the session.
		dec.Allowed = true
		dec.LocalUsable = true
		if errors.Is(authErr, claude.ErrUnusableServerAuth) {
			dec.Reason = "Server returned unusable Claude credentials; using valid local credentials."
		} else {
			dec.Reason = "Auth sync temporarily unavailable; using valid local credentials."
		}
		return dec
	}
	if authErr != nil && resp != nil && !strings.EqualFold(strings.TrimSpace(resp.Status), "offline") {
		dec.Allowed = false
		dec.Reason = "Failed to apply authoritative Claude credentials: " + authErr.Error()
	}
	return dec
}

func localMatchesVerifiedCanonical(resp *orchestrator.AuthRetrieveResponse, authPath string) bool {
	if resp == nil || !strings.EqualFold(strings.TrimSpace(resp.VerificationState), "verified") {
		return false
	}
	snap, err := claude.ReadAuthSnapshot(false)
	if err != nil || !snap.Usable {
		return false
	}
	if digest := strings.TrimSpace(resp.CanonicalDigest); digest != "" && snap.DigestForServer() == digest {
		return true
	}
	return len(resp.Auth) > 0 && claude.AuthMatchesCanonical(authPath, resp.Auth)
}

func failedCanonicalExplicitlyAllowsLocal(resp *orchestrator.AuthRetrieveResponse, authPath string, secure bool) bool {
	if resp == nil ||
		resp.CandidateCredentialRejected ||
		resp.CandidateRejectedDefinitive ||
		!strings.EqualFold(strings.TrimSpace(resp.VerificationState), "failed") ||
		resp.CandidateMatchesFailedHead == nil ||
		*resp.CandidateMatchesFailedHead ||
		!localAuthFresh(authPath, secure) {
		return false
	}
	return claude.HasUsableAuth()
}

func localAuthFresh(authPath string, secure bool) bool {
	if fresh, err := claude.IsFresh(authPath, claude.MaxAge24h); err == nil && fresh {
		return true
	}
	if secure {
		fresh, err := claude.IsFresh(authPath, claude.MaxAge7d)
		return err == nil && fresh
	}
	return false
}

func safeLifecycleText(value string, portable bool) string {
	if portable {
		return ui.PlainInline(value)
	}
	return ui.CleanInline(value)
}

func footerCaps(caps ui.Caps, minimal bool) ui.Caps {
	if minimal {
		return ui.MinimalCaps(caps)
	}
	return caps
}

// startProgress opens a stderr progress line for one foreground step. Silent,
// --skip-boot and --minimal runs stay exactly as quiet as before, and --debug
// keeps its log lines unbroken: all of them get nil, which every Progress
// method accepts.
func startProgress(ctx context.Context, opts Options, logger *slog.Logger, topic, message string) *ui.Progress {
	if opts.SkipBoot || opts.Minimal || (logger != nil && logger.Enabled(ctx, slog.LevelDebug)) {
		return nil
	}
	return ui.StartProgress(updateprogress.Output(ctx, os.Stderr), ui.DetectCapsFor(updateprogress.Output(ctx, os.Stderr), themeFromConfig(opts.Config)), "clx", topic, message)
}

// includeAuth false makes this a content-only exchange: no snapshot, no
// candidate, no digest, and no auth block applied. The auth response comes back
// nil and the error return carries only the bundle/content outcome, so a caller
// that never asked about credentials cannot be told anything about them.
func bootstrap(
	ctx context.Context, client *orchestrator.Client, logger *slog.Logger,
	concurrent bool, authPath string, includeAuth bool,
) (*orchestrator.AuthRetrieveResponse, error, bool, summary.ResourceSync, summary.ResourceSync, summary.ResourceSync, *orchestrator.FleetSessions) {
	return bootstrapWithProgress(ctx, client, logger, concurrent, authPath, includeAuth, nil)
}

// bootstrapWithProgress is bootstrap with an in-flight progress line that is
// cleared as soon as the network exchange returns, before any apply step can
// print its own notice.
func bootstrapWithProgress(
	ctx context.Context, client *orchestrator.Client, logger *slog.Logger,
	concurrent bool, authPath string, includeAuth bool, progress *ui.Progress, launchArgs ...[]string,
) (*orchestrator.AuthRetrieveResponse, error, bool, summary.ResourceSync, summary.ResourceSync, summary.ResourceSync, *orchestrator.FleetSessions) {
	if communicator.SyncManaged(client.BaseURL) {
		var args []string
		if len(launchArgs) > 0 {
			args = launchArgs[0]
		}
		// A primed owner already holds current content (pushed invalidations
		// keep it so): the launch fetches only what it needs before exec.
		cached := includeAuth && communicator.Primed(ctx, client.BaseURL, "claude", authPath)
		var out communicator.SyncResult
		var err error
		if cached {
			out, err = sharedAuthOnly(ctx, client, authPath, args)
		} else {
			out, err = sharedSync(ctx, client, authPath, "bootstrap", includeAuth, false, args)
		}
		var auth *orchestrator.AuthRetrieveResponse
		var refusal *orchestrator.HTTPError
		if errors.As(err, &refusal) && refusal.StatusCode == 422 {
			auth = &orchestrator.AuthRetrieveResponse{Status: "error", Message: err.Error()}
		}
		var sessions *orchestrator.FleetSessions
		if len(out.Auth) > 0 {
			if decodeErr := json.Unmarshal(out.Auth, &auth); decodeErr != nil {
				err = errors.Join(err, decodeErr)
			}
		}
		if len(out.Sessions) > 0 {
			if decodeErr := json.Unmarshal(out.Sessions, &sessions); decodeErr != nil {
				err = errors.Join(err, decodeErr)
			}
		}
		// The launch gate explains an unconfirmed upload only from a response that
		// carries the reason; without one it can say nothing but "unavailable".
		if includeAuth && auth == nil && err != nil && orchestrator.IsUnresolvedUpload(err.Error()) {
			auth = &orchestrator.AuthRetrieveResponse{Status: "offline", Message: err.Error()}
		}
		if cached {
			current := summary.ResourceSync{Checked: true}
			return auth, err, out.AuthSynced, current, current, current, sessions
		}
		return auth, err, out.AuthSynced, resourceFromWire(out.Resources["agents"]), resourceFromWire(out.Resources["config"]), resourceFromWire(out.Resources["skills"]), sessions
	}

	release, err := communicator.Fence(ctx, client.BaseURL, "claude", authPath)
	if err != nil {
		return nil, err, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
	}
	defer release()
	if includeAuth && pendingAuthBlocks(client.BaseURL, authPath) {
		unresolved := errors.New(orchestrator.UnresolvedUploadMessage)
		return &orchestrator.AuthRetrieveResponse{Status: "offline", Message: unresolved.Error()}, unresolved, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
	}

	ctx, bootSpan := tracing.Start(ctx, "cxx.lifecycle.bootstrap",
		tracing.String("wrapper.engine", "claude"),
		tracing.Bool("wrapper.concurrent", concurrent),
	)
	defer bootSpan.End()

	authSnapshot := claude.AuthSnapshot{Path: authPath}
	digest := ""
	var (
		candidate         []byte
		candidatePossible bool
	)
	// Content-only passes never read the credential file: reading it is itself
	// part of the credential exchange this mode exists to avoid.
	if includeAuth {
		if snap, err := claude.ReadAuthForRetrieveSnapshot(); err == nil {
			authSnapshot = snap
			if snap.Usable {
				digest = snap.DigestForServer()
				candidatePossible = true
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			failure := &orchestrator.AuthRetrieveResponse{Status: "error", Message: err.Error()}
			return failure, fmt.Errorf("read authoritative Claude credentials: %w", err), false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
		}
	}
	skipContent := communicator.CachedContent(ctx)
	var agentsDigest, configDigest string
	if !skipContent {
		agentsDigest = fileDigest(agentsPath())
		configDigest = fileDigest(settingsPath())
	}

	username := ""
	home := ""
	if u, err := user.Current(); err == nil && u != nil {
		username = u.Username
	}
	if h, err := os.UserHomeDir(); err == nil {
		home = h
	}

	bctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	// Advertise on-disk digests for the flat collections AND the skills (skills
	// ride the same `artifacts` map under the "skill" key) so the server can omit
	// unchanged content.
	var reqArtifacts map[string]map[string]string
	if !skipContent {
		reqArtifacts = artifactDigestsForRequest()
		if skillDigests := skillDigestsForRequest(); len(skillDigests) > 0 {
			if reqArtifacts == nil {
				reqArtifacts = map[string]map[string]string{}
			}
			reqArtifacts["skill"] = skillDigests
		}
	}

	var (
		bundleCandidateSnapshot claude.AuthSnapshot
		bundleCandidateIntent   claude.LogoutIntentGeneration
		bundleCandidateSent     bool
		resp                    *orchestrator.BundleResponse
		failedHead              *orchestrator.BundleResponse
		berr                    error
		rejectedCanonical       *orchestrator.RejectedCanonicalReport
	)
	// Claude Code cleared the login this wrapper installed after the provider
	// refused its refresh: report that exact canonical so this answer, and the
	// account pool, stop offering it.
	if includeAuth && !candidatePossible && claude.IsDeadTokenClear(authSnapshot.Raw) {
		rejectedCanonical = pendingRejectedCanonical(ctx, logger)
	}
	for attempt := 0; attempt < 2; attempt++ {
		releaseBundleUpload := func() {}
		canonicalRetrieveOnly := false
		if candidatePossible {
			snap, intent, release, err := claude.BeginChangedAuthUploadState()
			if errors.Is(err, os.ErrNotExist) {
				authSnapshot = claude.AuthSnapshot{Path: authPath}
				digest = ""
			} else if err != nil {
				if failedHead != nil {
					return failedHead.Auth, fmt.Errorf("stabilize Claude candidate for bundle: %w", err), false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, failedHead.Sessions
				}
				failure := &orchestrator.AuthRetrieveResponse{Status: "error", Message: err.Error()}
				return failure, fmt.Errorf("stabilize Claude candidate for bundle: %w", err), false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
			} else {
				authSnapshot = snap
				digest = snap.DigestForServer()
				accountID, _ := client.Pool.Binding()
				if !snap.Usable || intent.Blocks(snap) {
					release()
				} else if attempt == 0 && snap.ServerDigest != "" && accountID > 0 && !intent.Exists {
					canonicalRetrieveOnly = true
					// This native credential pair already has a canonical digest and
					// an account binding. Retrieve that account's latest head without
					// repeating candidate discovery or holding the writer lock over
					// HTTP. Unknown accounts/logins and logout acknowledgements still
					// use the serialized candidate transaction below.
					release()
				} else {
					candidate = snap.Upload
					bundleCandidateSnapshot = snap
					bundleCandidateIntent = intent
					bundleCandidateSent = true
					releaseBundleUpload = release
				}
			}
		}

		// The live sync path. Attributes stay at the shape of the exchange —
		// whether a candidate was offered, what status came back — because the
		// request body and the response both carry credentials.
		bctx, syncSpan := tracing.Start(bctx, "cxx.sync.bootstrap",
			tracing.String("wrapper.engine", "claude"),
			tracing.Bool("wrapper.auth_candidate_offered", bundleCandidateSent),
		)
		var includeContent *bool
		if skipContent {
			includeContent = new(bool)
		}
		resp, berr = client.SyncBootstrap(bctx, orchestrator.BundleRequest{
			VersionProbe:   claude.Version,
			IncludeContent: includeContent,
			Engine:         "claude",
			IncludeAuth:    includeAuth,
			AuthDigest:     digest,
			AuthCandidate:  candidate,
			Agents:         agentsDigest,
			Config:         configDigest,
			Home:           home,
			Username:       username,
			Artifacts:      reqArtifacts,
			// Never beside a candidate: the report names the cleared file's
			// predecessor, a candidate names a usable login.
			RejectedCanonical: rejectedCanonicalWithout(candidate, rejectedCanonical),
		})
		progress.Clear()
		if berr == nil && resp != nil && resp.Auth != nil {
			settleRejectedCanonical(ctx, logger, rejectedCanonicalWithout(candidate, rejectedCanonical), resp.Auth)
		}
		if berr != nil {
			syncSpan.Fail(berr)
		} else if resp != nil && resp.Auth != nil {
			syncSpan.SetString("wrapper.auth_status", resp.Auth.Status)
		}
		syncSpan.End()
		releaseBundleUpload()

		// A failed head may differ from the still-runnable local login. Only
		// candidate arbitration can prove that distinction; retry once with
		// the serialized candidate path instead of guessing from digests.
		if canonicalRetrieveOnly && berr == nil && resp != nil && resp.Auth != nil && strings.EqualFold(strings.TrimSpace(resp.Auth.VerificationState), "failed") {
			failedHead = resp
			continue
		}
		break
	}

	if failedHead != nil && berr == nil && (resp == nil || resp.Auth == nil ||
		(!strings.EqualFold(strings.TrimSpace(resp.Auth.VerificationState), "verified") &&
			!strings.EqualFold(strings.TrimSpace(resp.Auth.VerificationState), "failed"))) {
		// The retry must establish a new authoritative verdict before it can
		// supersede the failed head. Outages and incomplete replies provide no
		// evidence that the local credential pair differs from that failed head.
		berr = errors.New("candidate arbitration did not resolve failed canonical credentials")
	}

	if berr != nil {

		var refusal *orchestrator.HTTPError
		scope, removed := orchestrator.EngineDisabledScope(berr)
		if !concurrent && ((errors.As(berr, &refusal) && memoryrouting.TrustLost(refusal.Code)) || (removed && scope == config.EngineDisabledScopeHost)) {
			if err := stripMemoryRouting(authPath); err != nil {
				var rejected *orchestrator.AuthRetrieveResponse
				if failedHead != nil {
					rejected = failedHead.Auth
				}
				return rejected, errors.Join(berr, fmt.Errorf("managed memory cleanup incomplete: %w", err)), false, summary.ResourceSync{}, summary.ResourceSync{Checked: true, Err: err}, summary.ResourceSync{}, nil
			}
		}
		if failedHead != nil {
			// Trust-loss cleanup above is mandatory even when this retry cannot
			// supersede the earlier failed credential verdict.
			return failedHead.Auth, berr, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, failedHead.Sessions
		}
		// Insecure-approval gate (423 pending / 403 denied) is not an outage:
		// map it to the auth status so the launch gate polls for approval
		// instead of falling through to the offline branch. A content-only pass
		// has no launch gate to inform and nobody to poll for: for it the same
		// refusal is simply a failed content sync.
		if st := orchestrator.InsecureStatusFromError(berr); includeAuth && st != "" {
			return &orchestrator.AuthRetrieveResponse{Status: st}, nil, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
		}
		// engine_disabled is likewise a reachable policy answer. Type it here so
		// the gate tells the fleet master switch (suspended) from host removal
		// (disabled) and neither can reach the offline cached-auth fallback.
		if st := orchestrator.EngineDisabledStatusFromError(berr); includeAuth && st != "" {
			return &orchestrator.AuthRetrieveResponse{Status: st, Message: berr.Error()}, nil, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
		}
		if !includeAuth {
			return nil, berr, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
		}
		if errors.As(berr, &refusal) && refusal.StatusCode == 422 {
			return &orchestrator.AuthRetrieveResponse{Status: "error", Message: berr.Error()}, berr, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
		}
		offline := &orchestrator.AuthRetrieveResponse{Status: "offline", Message: berr.Error()}
		return offline, berr, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, nil
	}

	var authResp *orchestrator.AuthRetrieveResponse
	authSynced := false
	if includeAuth {
		authResp = resp.Auth
		if authResp == nil {
			authResp = &orchestrator.AuthRetrieveResponse{Status: "offline", Message: "bundle missing auth block"}
		}
		if authResp.Host == nil && resp.Host != nil {
			authResp.Host = resp.Host
		}
	}
	if includeAuth && bundleCandidateSent && bundleCandidateIntent.Exists && authResp.AuthCandidateAccepted() {
		acknowledged, err := claude.ClearLogoutIntentIfUnchanged(bundleCandidateSnapshot.Generation, bundleCandidateIntent)
		if err != nil {
			return authResp, fmt.Errorf("acknowledge accepted Claude bundle candidate: %w", err), false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, resp.Sessions
		}
		if !acknowledged {
			logger.Debug("Claude auth or logout intent changed after accepted bundle candidate; preserving newer local state")
		}
	}
	if includeAuth && shouldWriteServerAuth(authResp.Status, authResp.Auth) && claude.ServerAuthMayReplace(
		authSnapshot,
		authResp.Auth,
		authResp.CanonicalLastRefresh,
		authResp.VerificationState,
		authResp.CandidateRejectedDefinitive,
	) {
		var applied bool
		var err error
		if authResp.PresentedOtherAccount() {
			// A newer timestamp on another account is not a rotation. Hold
			// the idle-child lock for the write or leave it to the live scope.
			applied, err = claude.WriteAssignedAccountIfCurrent(authResp.Auth, authResp.CanonicalDigest, authSnapshot.Generation, true)
		} else {
			applied, err = claude.WriteVerifiedServerAuthIfCurrentWithDigest(
				authResp.Auth, authResp.CanonicalDigest, authResp.VerificationState, authSnapshot.Generation,
			)
		}
		if errors.Is(err, claude.ErrAuthChildActive) && authResp.PresentedOtherAccount() {
			client.Pool.MarkRepair()
		} else if err != nil {
			logger.Warn("credentials.json write from bundle failed", "err", err)
			return authResp, err, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, resp.Sessions
		} else if applied {
			authSynced = true
			logger.Debug("credentials.json updated from /sync/bootstrap", "concurrent", concurrent)
		} else {
			logger.Debug("credentials.json changed while /sync/bootstrap was in flight; preserving local generation")
			if err := claude.BlockedCanonicalWriteError(authSnapshot, authResp.Auth, authResp.CandidateRejectedDefinitive); err != nil {
				return authResp, err, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, resp.Sessions
			}
			markLogoutRecovery(authResp)
		}
	}
	if includeAuth && bundleCandidateSent {
		if err := neutralizeRejectedSupersededBundleCandidate(authResp, bundleCandidateSnapshot); err != nil {
			return authResp, err, false, summary.ResourceSync{}, summary.ResourceSync{}, summary.ResourceSync{}, resp.Sessions
		}
	}

	agentsSync := summary.ResourceSync{}
	configSync := summary.ResourceSync{}
	nativeSkillsSync := summary.ResourceSync{}
	if !concurrent && !skipContent {
		agentsSync.Checked = true
		if len(resp.Agents) > 0 {
			if err := atomicWrite(agentsPath(), resp.Agents, 0o644); err != nil {
				logger.Debug("bundle agents write failed", "err", err)
				agentsSync.Err = err
			} else {
				agentsSync.Updated = true
				agentsSync.Err = managedfile.Record(agentsRecordPath(), managedfile.Digest(resp.Agents))
			}
		} else if resp.UnchangedAgents != "" {
			agentsSync.Err = managedfile.Record(agentsRecordPath(), resp.UnchangedAgents)
		}
		configSync.Checked = true
		// Settings: prefer the deep-merge partial (preserves user-owned keys);
		// fall back to the legacy wholesale write only for old servers that
		// don't return claude_settings.
		if resp.ClaudeSettings != nil {
			updated, err := applyManagedSettingsResult(resp.ClaudeSettings, logger)
			configSync.Updated = configSync.Updated || updated
			configSync.Err = errors.Join(configSync.Err, err)
		} else if len(resp.Config) > 0 {
			if err := atomicWrite(settingsPath(), resp.Config, 0o644); err != nil {
				logger.Debug("bundle settings write failed", "err", err)
				configSync.Err = errors.Join(configSync.Err, err)
			} else {
				configSync.Updated = true
			}
		}
		// Claude-native collections (subagents / commands / output-styles).
		// Folded into configSync for the boot-screen "config" dot; writes are
		// manifest-tracked and never touch user-authored files in those dirs.
		updated, err := applyClaudeArtifactsResult(ctx, resp.ClaudeArtifacts, logger)
		configSync.Updated = configSync.Updated || updated
		configSync.Err = errors.Join(configSync.Err, err)
		// Native skills remain the fallback for older servers and configurations
		// without central MCP. MCP-first servers send an empty collection to
		// retire previously managed native copies. Keep this on the skills marker.
		nativeSkillsSync = applyBundleClaudeSkills(ctx, resp.ClaudeSkills, logger)

		if resp.MemoryRouting != nil {
			var args []string
			if len(launchArgs) > 0 {
				args = memoryRoutingArgs(launchArgs[0])
			}
			updated, err := memoryrouting.ApplyWithWarnings("claude", filepath.Dir(authPath), resp.MemoryRouting, args, func(err error) {
				logger.Warn("memory routing reminder left unchanged", "err", err)
			})
			configSync.Checked = true
			configSync.Updated = configSync.Updated || updated
			configSync.Err = errors.Join(configSync.Err, err)
		}

	}
	return authResp, nil, authSynced, agentsSync, configSync, nativeSkillsSync, resp.Sessions
}

func neutralizeRejectedSupersededBundleCandidate(
	resp *orchestrator.AuthRetrieveResponse,
	submitted claude.AuthSnapshot,
) error {
	if resp == nil ||
		(!resp.CandidateCredentialRejected &&
			!resp.CandidateRejectedDefinitive &&
			resp.CandidateMatchesFailedHead == nil) {
		return nil
	}
	latest, err := claude.ReadAuthSnapshot(false)
	if err != nil || !latest.Usable || latest.Generation == submitted.Generation {
		return nil
	}
	intent, err := claude.CurrentLogoutIntentGeneration()
	if err != nil {
		return fmt.Errorf("inspect Claude logout intent after candidate response: %w", err)
	}
	if intent.Exists || claude.SameCredentialPair(latest.Raw, submitted.Raw) {
		// Logout remains authoritative, and a byte-different rewrite of the same
		// provider credential pair is still the exact rejected credential.
		return nil
	}

	// Candidate verdicts are generation-bound. A different runnable native
	// login completed while A was in flight, so neither A's rejection nor its
	// comparison with the failed server head says anything about C.
	resp.Status = "upload_required"
	resp.Message = "Local Claude credentials changed while candidate verification was in flight; upload the newer generation."
	resp.VerificationState = ""
	resp.CandidateCredentialRejected = false
	resp.CandidateRejectedDefinitive = false
	resp.CandidateMatchesFailedHead = nil
	resp.CandidateResult = ""
	resp.Auth = nil
	return nil
}

func combineResourceSync(states ...summary.ResourceSync) summary.ResourceSync {
	if len(states) == 0 {
		return summary.ResourceSync{}
	}
	combined := summary.ResourceSync{Checked: true}
	for _, state := range states {
		combined.Checked = combined.Checked && state.Checked
		combined.Updated = combined.Updated || state.Updated
		combined.Err = errors.Join(combined.Err, state.Err)
	}
	return combined
}

// combineOptionalResourceSync folds a resource outcome into an already-probed
// marker only when the server actually advertised that resource. This keeps an
// older server that omits claude_skills from turning a successful skills probe
// into an unchecked/skipped result.
func combineOptionalResourceSync(base, optional summary.ResourceSync) summary.ResourceSync {
	if !optional.Checked && !optional.Updated && optional.Err == nil {
		return base
	}
	return combineResourceSync(base, optional)
}

func applyBundleClaudeSkills(ctx context.Context, items []orchestrator.CollectionItem, logger *slog.Logger) summary.ResourceSync {
	if items == nil {
		return summary.ResourceSync{}
	}
	updated, err := applyClaudeSkillsResult(ctx, items, logger)
	return summary.ResourceSync{Checked: true, Updated: updated, Err: err}
}

func pushAuthCandidate(ctx context.Context, client *orchestrator.Client, snap claude.AuthSnapshot, logger *slog.Logger, session *claude.AuthSession) error {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, current, err := storeChangedAuthCandidate(cctx, client)
	if err != nil {
		return err
	}
	if err := updateAuthSessionSecurity(session, resp); err != nil {
		return fmt.Errorf("persist API host security state after auth candidate: %w", err)
	}
	if current.Generation != snap.Generation {
		logger.Debug("auth candidate changed before store; uploading latest generation")
	}
	snap = current
	if resp != nil && len(resp.Auth) > 0 && claude.ServerAuthMayReplace(
		snap,
		resp.Auth,
		resp.CanonicalLastRefresh,
		resp.VerificationState,
		resp.CandidateRejectedDefinitive,
	) {
		applied, werr := claude.WriteVerifiedServerAuthIfCurrentWithDigest(
			resp.Auth,
			resp.CanonicalDigest,
			resp.VerificationState,
			snap.Generation,
		)
		if werr != nil {
			return fmt.Errorf("auth write-back after upload: %w", werr)
		}
		if !applied {
			if blockedErr := claude.BlockedCanonicalWriteError(snap, resp.Auth, resp.CandidateRejectedDefinitive); blockedErr != nil {
				return fmt.Errorf("auth write-back after upload: %w", blockedErr)
			}
			logger.Debug("auth changed during upload; preserving newer local generation")
		}
	}
	return nil
}

// storeChangedAuthCandidate is the single automatic AuthStore transaction.
// The auth-file and logout-marker lease remains held for the full network call,
// so an explicit logout orders wholly before or after it. A marker for an older
// generation is acknowledged only after the server accepts this exact upload.
func storeChangedAuthCandidate(ctx context.Context, client *orchestrator.Client) (*orchestrator.AuthRetrieveResponse, claude.AuthSnapshot, error) {
	snap, intent, releaseUpload, err := claude.BeginChangedAuthUploadStateContext(ctx)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && claude.HasLogoutIntent() {
			return nil, claude.AuthSnapshot{}, claude.ErrAuthUploadBlockedByLogout
		}
		return nil, claude.AuthSnapshot{}, err
	}
	defer releaseUpload()
	if intent.Blocks(snap) {
		releaseUpload()
		return nil, snap, claude.ErrAuthUploadBlockedByLogout
	}
	resp, err := client.AuthStore(ctx, snap.Upload)
	releaseUpload()
	if err != nil {
		return resp, snap, err
	}
	if !intent.Exists {
		return resp, snap, nil
	}
	if !resp.AuthCandidateAccepted() {
		return resp, snap, fmt.Errorf("%w: server did not accept the pending login generation", claude.ErrAuthUploadBlockedByLogout)
	}
	acknowledged, err := claude.ClearLogoutIntentIfUnchangedContext(ctx, snap.Generation, intent)
	if err != nil {
		return resp, snap, fmt.Errorf("acknowledge accepted Claude auth candidate: %w", err)
	}
	if !acknowledged {
		return resp, snap, claude.ErrAuthUploadBlockedByLogout
	}
	return resp, snap, nil
}

// serverSettledLocalLogin reports whether this launch's exchange proves that
// nothing of the local login is left to upload: the server accepted it, holds
// it under an account, or refused it for good. An unverified head, a pending
// upload, an unavailable runner or a network error prove nothing; the upload
// may yet succeed. This follows the relaxed flush of a live switch, and adds
// runner_updated_auth_invalid: the launch already refuses that local pair as
// possibly spent.
func serverSettledLocalLogin(resp *orchestrator.AuthRetrieveResponse, uploadErr error) bool {
	if resp.AuthCandidateAccepted() || resp.PresentedOtherAccount() {
		return true
	}
	if resp != nil && (resp.CandidateRejectedDefinitive || resp.CandidateCredentialRejected ||
		(resp.CandidateMatchesFailedHead != nil && *resp.CandidateMatchesFailedHead)) {
		return true
	}
	if orchestrator.IsDefinitiveAuthCandidateRejection(uploadErr) || orchestrator.IsUnsafeRunnerUpdatedAuthError(uploadErr) {
		return true
	}
	var refused *orchestrator.HTTPError
	return errors.As(uploadErr, &refused) && refused.StatusCode == http.StatusConflict && refused.Code == "account_removed"
}

// uploadPendingError refuses an account assignment over a local login that
// exists nowhere else. The failed upload is named by status and code only and
// is not wrapped: the refusal is this launch's own, not that HTTP answer.
func uploadPendingError(uploadErr error) error {
	detail := ""
	var refused *orchestrator.HTTPError
	if errors.As(uploadErr, &refused) {
		detail = " (the last upload attempt was answered " + strings.TrimSpace(fmt.Sprintf("%d %s", refused.StatusCode, refused.Code)) + ")"
	} else if uploadErr != nil {
		detail = " (the last upload attempt failed)"
	}
	return errors.New("upload pending: the local Claude login has not reached the orchestrator" + detail + ", and the assigned account's credentials would replace it; retry when the orchestrator accepts the upload (`clx sync`), or sign in again with `clx auth login`")
}

func needsInteractiveAuthRecovery(dec orchestrator.AuthDecision, uploadErr error, localUsable bool) bool {
	if orchestrator.IsUnsafeRunnerUpdatedAuthError(uploadErr) {
		// The pre-refresh token may already be spent, so it must never launch.
		// A fresh interactive provider login is nevertheless the safe recovery.
		return true
	}
	if orchestrator.IsDefinitiveAuthCandidateRejection(uploadErr) {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(dec.Status), "valid") && strings.Contains(strings.ToLower(dec.Reason), "live verification") {
		return true
	}
	if !dec.Allowed && strings.Contains(strings.ToLower(dec.Reason), "live verification") {
		return true
	}
	if strings.Contains(strings.ToLower(dec.Reason), "explicitly logged out") {
		return true
	}
	if localUsable {
		// Upload/control-plane convergence is best-effort when Claude already has
		// runnable local credentials. Do not turn a retryable store failure into
		// an unnecessary second login.
		return false
	}
	switch strings.ToLower(strings.TrimSpace(dec.Status)) {
	case "valid", "current", "ok", "unchanged", "updated", "outdated", "missing", "upload_required", "offline", "error", "credential_rejected", "":
		return !authDecisionIsPolicyDenial(dec)
	}
	return false
}

func authDecisionIsPolicyDenial(dec orchestrator.AuthDecision) bool {
	if dec.NeedsApprovalPoll {
		return true
	}
	reason := strings.ToLower(dec.Reason)
	for _, marker := range []string{
		"api disabled",
		"invalid api key",
		"engine disabled",
		"disabled fleet-wide",
		"disabled for this host",
		"installation id mismatch",
		"ip binding mismatch",
		"reverse dns mismatch",
		"insecure host approval",
	} {
		if strings.Contains(reason, marker) {
			return true
		}
	}
	return false
}

func isRetryableAuthSyncFailure(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var httpErr *orchestrator.HTTPError
	if errors.As(err, &httpErr) {
		switch strings.ToLower(strings.TrimSpace(httpErr.Code)) {
		case "api_disabled",
			"engine_disabled",
			"invalid_api_key",
			"installation_id_mismatch",
			"ip_mismatch",
			"reverse_dns_mismatch",
			"insecure_pending",
			"insecure_denied",
			"runner_updated_auth_invalid":
			return false
		}
		return httpErr.StatusCode == 408 || httpErr.StatusCode == 429 || httpErr.StatusCode >= 500
	}
	// Transport/DNS/TLS failures have no HTTP response and are retryable. Stable
	// host-policy denials arrive as typed HTTPError values above.
	return true
}

func recoveryReason(dec orchestrator.AuthDecision, uploadErr error) string {
	if uploadErr != nil {
		return "Local Claude credentials were not accepted by the server: " + uploadErr.Error()
	}
	if dec.Reason != "" {
		return dec.Reason
	}
	return "Claude credentials are missing from the orchestrator."
}

// recoverClaudeAuth asks for a native login and uploads it. expect is the
// account this host is bound to, captured before anything is uploaded (a
// store answer can rebind the pool): the prompt names it, and a login of
// another account is reported as such instead of being taken for a repair.
func recoverClaudeAuth(ctx context.Context, cfg *config.Config, client *orchestrator.Client, logger *slog.Logger, reason string, session *claude.AuthSession, expect loginAccount) error {
	if !lifecycleIsTerminal(int(os.Stdin.Fd())) || !lifecycleIsTerminal(int(os.Stdout.Fd())) || !lifecycleIsTerminal(int(os.Stderr.Fd())) {
		return errAuthRecoveryNonInteractive
	}
	fmt.Fprintln(updateprogress.Output(ctx, os.Stderr))
	var details []string
	if strings.TrimSpace(reason) != "" {
		details = append(details, reason)
	}
	if hint := expect.SignInHint(); hint != "" {
		details = append(details, hint)
	}
	ok, err := ui.Confirm(ctx, ui.DetectCapsFor(updateprogress.Output(ctx, os.Stderr), ""), promptIn, updateprogress.Output(ctx, os.Stderr), ui.Question{
		Prefix: "clx", Topic: ui.TopicAuth, Tone: ui.ToneWarn,
		Title:      "Run `claude auth login` now?",
		Details:    append(details, "The new credentials are uploaded to the orchestrator and verified."),
		DefaultYes: true,
	})
	if err != nil {
		if errors.Is(err, ui.ErrPromptCancelled) {
			return errAuthRecoveryDeclined
		}
		return fmt.Errorf("read auth recovery answer: %w", err)
	}
	if !ok {
		return errAuthRecoveryDeclined
	}
	for {
		err := loginAndUploadClaude(ctx, cfg, client, logger, session, expect)
		var mismatch *loginAccountMismatch
		if !errors.As(err, &mismatch) {
			return err
		}
		// The other account's login is now that account's credentials on the
		// server; this host stays bound to the expected one. Never continue
		// on it silently: say so and offer the right sign-in.
		again, askErr := ui.Confirm(ctx, ui.DetectCapsFor(updateprogress.Output(ctx, os.Stderr), ""), promptIn, updateprogress.Output(ctx, os.Stderr), ui.Question{
			Prefix: "clx", Topic: ui.TopicAuth, Tone: ui.ToneWarn,
			Title: "Sign in again as " + mismatch.Expected.String() + "?",
			Details: []string{
				"You signed in as " + mismatch.SignedIn.String() + ", this host is bound to " + mismatch.Expected.String() + ".",
				"Choose " + mismatch.Expected.String() + " on the sign-in page.",
			},
			DefaultYes: true,
		})
		if askErr != nil || !again {
			return mismatch
		}
	}
}

// loginAndUploadClaude runs `claude auth login` once and uploads the result.
func loginAndUploadClaude(ctx context.Context, cfg *config.Config, client *orchestrator.Client, logger *slog.Logger, session *claude.AuthSession, expect loginAccount) error {
	beforeLogin, beforeLoginErr := claude.ReadAuthSnapshot(false)
	if beforeLoginErr != nil && !errors.Is(beforeLoginErr, os.ErrNotExist) {
		return fmt.Errorf("snapshot Claude credentials before login: %w", beforeLoginErr)
	}
	beforeIntent, err := claude.CurrentLogoutIntentGeneration()
	if err != nil {
		return fmt.Errorf("snapshot Claude logout intent before login: %w", err)
	}
	exit, err := claude.RunWithAuthSession(ctx, cfg, []string{"auth", "login"}, session)
	if err != nil {
		return fmt.Errorf("claude auth login: %w", err)
	}
	if exit != 0 {
		return fmt.Errorf("claude auth login exited with status %d", exit)
	}
	snap, intent, releaseUpload, err := claude.BeginAuthUploadState()
	if err != nil {
		return fmt.Errorf("read Claude credentials after login: %w", err)
	}
	defer releaseUpload()
	secureHost := cfg != nil && cfg.Host.Secure
	if !snap.Usable || !localAuthFresh(snap.Path, secureHost) {
		releaseUpload()
		return errors.New("claude auth login completed without fresh runnable local credentials")
	}
	if beforeLoginErr == nil && beforeIntent.Blocks(beforeLogin) &&
		(snap.Generation == beforeLogin.Generation || claude.SameCredentialPair(snap.Raw, beforeLogin.Raw)) {
		releaseUpload()
		return errors.New("claude auth login did not replace the explicitly logged-out credential pair")
	}
	resp, err := client.AuthStore(ctx, snap.Upload)
	releaseUpload()
	if err != nil {
		if isRetryableAuthSyncFailure(err) {
			acknowledged, clearErr := claude.ClearLogoutIntentIfUnchanged(snap.Generation, intent)
			if clearErr != nil {
				return fmt.Errorf("acknowledge fresh Claude login after deferred upload: %w", clearErr)
			}
			if !acknowledged || !localAuthFresh(snap.Path, secureHost) {
				return errors.New("Claude credentials or logout intent changed while login upload was in flight")
			}
			logger.Warn("Claude login succeeded but server upload is deferred", "err", err)
			ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneOK, "auth", "Local Claude login is ready; server upload will retry on the next sync.")
			return nil
		}
		return fmt.Errorf("upload Claude credentials after login: %w", err)
	}
	if err := updateAuthSessionSecurity(session, resp); err != nil {
		return fmt.Errorf("persist API host security state: %w", err)
	}
	if mismatch := signedInOtherAccount(expect, resp); mismatch != nil {
		logger.Warn("Claude login belongs to another account than this host is bound to", "signed_in", mismatch.SignedIn.ID, "bound", mismatch.Expected.ID)
		return mismatch
	}
	if resp != nil && strings.EqualFold(strings.TrimSpace(resp.VerificationState), "failed") {
		return errors.New("uploaded Claude credentials failed live verification")
	}
	if !resp.AuthCandidateAccepted() {
		// Canonical-win arbitration still has to converge local auth even though
		// it does not acknowledge this login. A different verified canonical may
		// safely clear a prior logout marker and continue; otherwise surface the
		// rejected recovery attempt instead of claiming success.
		if resp != nil && len(resp.Auth) > 0 && claude.ServerAuthMayReplace(
			snap,
			resp.Auth,
			resp.CanonicalLastRefresh,
			resp.VerificationState,
			resp.CandidateRejectedDefinitive,
		) {
			applied, writeErr := claude.WriteVerifiedServerAuthIfCurrentWithDigest(
				resp.Auth,
				resp.CanonicalDigest,
				resp.VerificationState,
				snap.Generation,
			)
			if writeErr != nil {
				if errors.Is(writeErr, claude.ErrUnusableServerAuth) && claude.HasUsableAuth() {
					return errors.New("the server rejected the new login and returned unusable canonical Claude credentials")
				}
				return fmt.Errorf("apply authoritative Claude credentials after rejected login: %w", writeErr)
			}
			if applied {
				ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, "auth", "Submitted login was not accepted; restored the server's verified Claude credentials.")
				return nil
			}
			if !applied {
				if blockedErr := claude.BlockedCanonicalWriteError(snap, resp.Auth, resp.CandidateRejectedDefinitive); blockedErr != nil {
					return fmt.Errorf("apply authoritative Claude credentials after rejected login: %w", blockedErr)
				}
			}
		}
		return errors.New("the server did not accept the uploaded Claude credential generation")
	}
	unchanged, err := claude.ClearLogoutIntentIfUnchanged(snap.Generation, intent)
	if err != nil {
		return fmt.Errorf("acknowledge prior Claude logout intent: %w", err)
	}
	if !unchanged {
		return errors.New("Claude credentials or logout intent changed while login upload was in flight")
	}
	if resp != nil && len(resp.Auth) > 0 && claude.ServerAuthMayReplace(snap, resp.Auth, resp.CanonicalLastRefresh, resp.VerificationState, resp.CandidateRejectedDefinitive) {
		applied, err := claude.WriteVerifiedServerAuthIfCurrentWithDigest(
			resp.Auth,
			resp.CanonicalDigest,
			resp.VerificationState,
			snap.Generation,
		)
		if err != nil {
			if errors.Is(err, claude.ErrUnusableServerAuth) && claude.HasUsableAuth() {
				logger.Warn("accepted login returned unusable canonical write-back; preserving local login", "err", err)
				ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, "auth", "Server write-back was unusable; keeping the accepted local Claude login.")
				return nil
			}
			return fmt.Errorf("apply accepted Claude credentials: %w", err)
		}
		if !applied {
			if blockedErr := claude.BlockedCanonicalWriteError(snap, resp.Auth, resp.CandidateRejectedDefinitive); blockedErr != nil {
				return fmt.Errorf("apply accepted Claude credentials: %w", blockedErr)
			}
		}
	}
	ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneOK, "auth", "Claude credentials uploaded and accepted by the server.")
	return nil
}

func shouldWriteServerAuth(status string, auth []byte) bool {
	if len(auth) == 0 {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "valid", "outdated", "updated", "missing":
		return true
	default:
		return false
	}
}

func markLogoutRecovery(resp *orchestrator.AuthRetrieveResponse) {
	if resp == nil || !claude.HasLogoutIntent() {
		return
	}
	resp.Status = "missing"
	resp.Auth = nil
	resp.VerificationState = ""
	resp.Message = "Local Claude logout is authoritative; re-authentication is required."
}

func agentsPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude", "CLAUDE.md")
}

func settingsPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude", "settings.json")
}

func atomicWrite(path string, body []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".new"
	if err := os.WriteFile(tmp, body, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func fileDigest(p string) string {
	raw, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func snapshotAuthGeneration() claude.AuthGeneration {
	snap, err := claude.ReadAuthSnapshot(false)
	if err != nil {
		return claude.AuthGeneration{}
	}
	return snap.Generation
}

func maybePostRunAuthUpload(client *orchestrator.Client, logger *slog.Logger, before claude.AuthGeneration, session *claude.AuthSession) (string, ui.Tone) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	path, _ := claude.AuthPath()

	release, err := communicator.Fence(ctx, client.BaseURL, "claude", path)
	if err != nil {
		return "final sync unavailable", ui.ToneFail
	}
	defer release()
	if pendingAuthBlocks(client.BaseURL, path) {
		return "upload outcome unknown", ui.ToneFail
	}

	status, tone := "upload failed", ui.ToneFail
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			if err := waitAuthRetry(ctx, time.Duration(attempt)*200*time.Millisecond); err != nil {
				break
			}
		}
		// Share the overall budget: a healthy runner may need more than five
		// seconds, and abandoning it just queues the same credential again.
		var attemptErr error
		status, tone, attemptErr = postRunAuthUploadAttemptWithError(ctx, client, logger, before, session)
		var httpErr *orchestrator.HTTPError
		if errors.As(attemptErr, &httpErr) && httpErr.StatusCode >= 400 && httpErr.StatusCode < 500 && httpErr.StatusCode != 429 {
			break // Permanent refusal or ambiguous write: never replay it.
		}
		if tone != ui.ToneFail && status != "newer local kept" {
			return status, tone
		}
		if ctx.Err() != nil {
			break
		}
	}
	if status == "newer local kept" {
		status = "newer local not uploaded"
	}
	logger.Warn("Claude credential sync incomplete; final insecure-session cleanup still applies", "status", status)
	return status, ui.ToneFail
}

func postRunAuthUploadAttempt(ctx context.Context, client *orchestrator.Client, logger *slog.Logger, before claude.AuthGeneration, session *claude.AuthSession) (string, ui.Tone) {
	status, tone, _ := postRunAuthUploadAttemptWithError(ctx, client, logger, before, session)
	return status, tone
}

func postRunAuthUploadAttemptWithError(ctx context.Context, client *orchestrator.Client, logger *slog.Logger, before claude.AuthGeneration, session *claude.AuthSession) (string, ui.Tone, error) {
	current, err := claude.ReadAuthSnapshotContext(ctx, false)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		logger.Warn("read post-run Claude credentials failed", "err", err)
		return "credential read failed", ui.ToneFail, nil
	}
	if err == nil && claude.IsDeadTokenClear(current.Raw) {
		// Not a logout: Claude Code could not refresh the login. Report the
		// canonical this wrapper installed; the next launch repairs or logs in.
		if _, reportErr := reportRejectedCanonical(ctx, client, logger); reportErr != nil {
			logger.Debug("report rejected Claude login failed", "err", reportErr)
		}
		return "login rejected", ui.ToneWarn, nil
	}
	if err != nil || !current.Usable {
		marked, markErr := claude.MarkLogoutIfCurrentContext(ctx, before)
		if markErr != nil {
			logger.Warn("record Claude logout failed", "err", markErr)
			return "logout tracking failed", ui.ToneFail, nil
		}
		if marked {
			return "logged out", ui.ToneWarn, nil
		}
		return "not found", ui.ToneWarn, nil
	}
	if current.Generation == before && current.ServerDigest != "" {
		return "unchanged", ui.ToneOK, nil
	}
	// 15s budget: a login during the session is the one credential mint the
	// fleet must not lose. storeChangedAuthCandidate holds the auth transaction
	// through AuthStore, so explicit logout orders wholly before or after it.
	resp, snap, err := storeChangedAuthCandidate(ctx, client)
	if errors.Is(err, claude.ErrAuthUploadBlockedByLogout) {
		return "logged out", ui.ToneWarn, nil
	}
	if err != nil || len(snap.Upload) == 0 {
		if err != nil {
			logger.Debug("post-run auth upload failed", "err", err)
		}
		var httpErr *orchestrator.HTTPError
		if errors.As(err, &httpErr) && httpErr.Code == "communicator_outcome_unknown" {
			return "upload outcome unknown", ui.ToneFail, err
		}
		return "upload failed", ui.ToneFail, err
	}
	if err := updateAuthSessionSecurityContext(ctx, session, resp); err != nil {
		logger.Warn("persist post-run API host security state failed", "err", err)
		return "security state failed", ui.ToneFail, nil
	}
	if resp == nil || !strings.EqualFold(strings.TrimSpace(resp.VerificationState), "verified") ||
		(resp.Engine != "" && !strings.EqualFold(strings.TrimSpace(resp.Engine), "claude")) {
		logger.Warn("post-run auth response failed live verification")
		return "verification failed", ui.ToneFail, nil
	}
	converged := resp.AuthCandidateAccepted()
	if resp != nil && len(resp.Auth) > 0 && claude.ServerAuthMayReplace(
		snap,
		resp.Auth,
		resp.CanonicalLastRefresh,
		resp.VerificationState,
		resp.CandidateRejectedDefinitive,
	) {
		generation, applied, werr := claude.WriteSessionAuthIfCurrentWithDigest(
			ctx, resp.Auth,
			resp.CanonicalDigest,
			resp.VerificationState,
			snap.Generation,
		)
		if werr != nil {
			logger.Warn("post-run auth write-back failed", "err", werr)
			return "write-back failed", ui.ToneFail, nil
		}
		if !applied {
			return "newer local kept", ui.ToneWarn, nil
		}
		converged = true
		if generation != snap.Generation {
			if err := authnotice.Publish("claude", generation.Digest); err != nil {
				logger.Warn("Claude auth change notice unavailable", "err", err)
			}
		}
	} else if latest, latestErr := claude.ReadAuthSnapshotContext(ctx, false); latestErr != nil {
		logger.Warn("post-run auth generation recheck failed", "err", latestErr)
		return "generation check failed", ui.ToneFail, nil
	} else if latest.Generation != snap.Generation {
		return "newer local kept", ui.ToneWarn, nil
	}
	if !converged {
		return "arbitration incomplete", ui.ToneFail, nil
	}
	logger.Debug("post-run auth uploaded", "path", snap.Path, "generation", snap.Generation.Digest)
	return "uploaded", ui.ToneOK, nil
}

func markOfflineHealth(dots []ui.HealthDot) {
	for i := range dots {
		if dots[i].Name == "api" || dots[i].Name == "auth" {
			dots[i].Tone = ui.ToneWarn
		}
	}
}

func themeFromConfig(cfg *config.Config) string {
	if cfg == nil || cfg.EngineOptions.AdminThemeHint == nil {
		return ""
	}
	return *cfg.EngineOptions.AdminThemeHint
}

// concurrentNote picks the right "Concurrent" row text for the boot screen.
// The note makes clear that only managed writes are paused; credential
// freshness is still checked before launch.
func concurrentNote(concurrent bool, dec orchestrator.AuthDecision) string {
	if !concurrent {
		return ""
	}
	if dec.LocalUsable {
		return "Managed content sync paused; auth freshness remains active."
	}
	if !dec.Allowed {
		return "Local credentials missing or invalid."
	}
	return ""
}

// wrapperVersion returns a short identifier used to gate the one-shot legacy
// skill-dir cleanup. Falls back to "dev" so the sentinel still works in
// unconfigured local builds.
func wrapperVersion(cfg *config.Config) string {
	if cfg != nil && cfg.Wrapper.Version != "" {
		return cfg.Wrapper.Version
	}
	return "dev"
}

func currentWrapperVersion(opts Options, cfg *config.Config) string {
	if opts.WrapperVersion != "" {
		return opts.WrapperVersion
	}
	return wrapperVersion(cfg)
}

func buildSessionCounts(fs *orchestrator.FleetSessions) *summary.SessionCounts {
	if fs == nil {
		return nil
	}
	return &summary.SessionCounts{
		LocalNow: int64(ipc.CountActive("clx")),
		FleetNow: fs.Now,
		Today:    fs.Today,
		Month:    fs.Month,
	}
}

func caBundlePath(cfg *config.Config) string {
	if cfg == nil || cfg.Orchestrator.CABundlePath == nil {
		return ""
	}
	return *cfg.Orchestrator.CABundlePath
}

// Explicit trust loss removes only our reminders; outages preserve cached context.
func stripMemoryRouting(authPath string) error {
	_, err := memoryrouting.Apply("claude", filepath.Dir(authPath), &memoryrouting.Bundle{Enabled: false}, nil)
	return err
}

// rejectedCanonicalWithout drops a rejected-canonical report from a request
// that offers an auth candidate.
func rejectedCanonicalWithout(candidate []byte, report *orchestrator.RejectedCanonicalReport) *orchestrator.RejectedCanonicalReport {
	if len(candidate) > 0 {
		return nil
	}
	return report
}
