// Package orchestrator — auth_decide.go contains the launch-gate decision
// table that maps every (auth status, local-file, host-secure) tuple to a
// typed AuthDecision. Behavioural source of truth is the legacy bash block at
// fe70ac3:bin/cdx.d/05-main-46-entry.sh "AUTH_LAUNCH_ALLOWED" switch.
//
// The decision struct is consumed by lifecycle.Run; it intentionally carries
// the raw status string back so the boot screen and exit footer can render
// it without re-deriving.
package orchestrator

import (
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
)

// AuthDecision is the typed gate output. Allowed=true means lifecycle.Run
// proceeds to spawn Codex; otherwise lifecycle.Run prints Reason and exits
// non-zero. NeedsApprovalPoll asks the caller to render the insecure-approval
// status box and re-bundle on resolution.
type AuthDecision struct {
	Allowed            bool
	Status             string // echoed back, lower-cased
	Reason             string // human-facing refusal text
	NeedsApprovalPoll  bool   // true if status == "insecure"
	LocalUsable        bool   // true if we fell back to cached auth
	VerificationFailed bool   // true if the server confirmed live provider verification failed (needs `codex login`)
}

// LocalAuthProbe is the callback shape the decision engine uses to consult
// the local auth.json. Splitting these as functions keeps orchestrator/ free
// of any direct import on internal/codex (which depends on orchestrator/ via
// doctor.go).
//
//   - IsValid: structural check (matches legacy validate_auth_json_file).
//   - IsFresh: returns true if last_refresh is within `window`.
//   - LastRefresh: effective freshness time of the local file (last_refresh
//     stamp, or mtime for vanilla `codex login` files that carry none).
//
// Any may be nil — callers that don't care about offline fallback can
// pass an empty LocalAuthProbe.
type LocalAuthProbe struct {
	IsValid     func(path string) bool
	IsFresh     func(path string, window time.Duration) (bool, error)
	LastRefresh func(path string) (time.Time, error)
}

// MaxLocalAuthAge mirrors legacy MAX_LOCAL_AUTH_AGE_SECONDS (general).
const MaxLocalAuthAge = 24 * time.Hour

// MaxLocalAuthRecent mirrors legacy MAX_LOCAL_AUTH_RECENT_SECONDS
// (secure-host stretch window).
const MaxLocalAuthRecent = 7 * 24 * time.Hour

// UnresolvedUploadMessage is the lifecycle's marker error text for a credential
// upload whose outcome is unknown; Decide recognizes it to explain the refusal.
const UnresolvedUploadMessage = "previous auth upload outcome unresolved; reconcile before restarting sync"

// IsUnresolvedUpload recognizes both spellings of that state: the fence's marker
// error and the communicator worker's readback verdict ("outcome remains unknown").
func IsUnresolvedUpload(message string) bool {
	lower := strings.ToLower(message)
	return strings.Contains(lower, "upload outcome unresolved") || strings.Contains(lower, "upload outcome remains unknown")
}

// Decide returns the launch decision for a given auth-retrieve response. If
// the caller had a network/timeout error from AuthRetrieve and wants to
// attempt the offline fallback, it should synthesise a response with
// Status="offline" and Message=<original error string>.
//
//   - localAuthPath: absolute path to auth.json on disk; "" disables local
//     freshness checks.
//   - hostSecure:    true when the host is in the secure cohort (allowed to
//     stretch the cached window to 7 days).
//   - probe: optional callbacks to inspect local auth.json. Can be a zero
//     value; offline + concurrent fallbacks then refuse.
func Decide(resp *AuthRetrieveResponse, localAuthPath string, hostSecure bool, probe LocalAuthProbe) AuthDecision {
	d := AuthDecision{}
	if resp == nil {
		d.Reason = "Auth unavailable; refusing to start Codex."
		return d
	}
	status := strings.ToLower(strings.TrimSpace(resp.Status))
	d.Status = status

	// Server-side kill-switch trumps every other state.
	if resp.Versions != nil && resp.Versions.APIDisabled {
		d.Reason = "Auth API disabled by administrator."
		return d
	}
	// Installation-ID mismatch is a security stop; the server signals it via
	// a deny message that contains the literal "installation_id" token.
	if strings.Contains(strings.ToLower(resp.Message), "installation_id") {
		d.Reason = "Installation ID mismatch; refusing to sync."
		return d
	}
	// Reverse-DNS mismatch: the server resolved the caller's IP to a hostname
	// that does not match the registered FQDN. Surface the reason explicitly so
	// operators can diagnose split-horizon DNS or NAT setups without digging
	// through server logs.
	if strings.Contains(strings.ToLower(resp.Message), "reverse_dns") ||
		strings.Contains(strings.ToLower(resp.Message), "reverse dns") {
		d.Reason = "reverse DNS mismatch; refusing to sync."
		return d
	}
	// Static IP-binding mismatch: /sync/bootstrap represents the 401 body as an
	// offline sentinel. This is a reachable API policy denial, not an outage;
	// never fall back to cached credentials, even when they are still fresh.
	if strings.Contains(strings.ToLower(resp.Message), "ip_mismatch") {
		d.Reason = "IP binding mismatch (ip_mismatch; API is reachable): this host's current IP is not bound. Open " + consolelink.Place() + " and use Release IP binding for a controlled IP change, then retry."
		return d
	}
	// An earlier credential upload through the communicator has no confirmed
	// outcome. The launch stays refused (nothing may be replayed or overwritten
	// blindly) but the operator is told exactly why and how to resolve it; this must
	// never reach the offline cached-auth fallback below.
	if IsUnresolvedUpload(resp.Message) {
		d.Reason = "A previous credential upload has no confirmed outcome (marker .cxx-communicator-pending-auth.json in the native credential directory); refusing to start so nothing is replayed or overwritten blindly. Differing digests or timestamps do not settle it: the upload may have been committed and replaced since. Inspect the recovery state with `cdx auth-reconcile`; `cdx auth-reconcile --accept-server` explicitly adopts a verified same-account server credential with a local backup. Either sign in again with `cdx login`, which replaces the local credential through the normal flow, or decide explicitly, after verifying that the credential you keep is the intended one for this account, to remove the marker yourself. Never print credentials to compare them."
		return d
	}
	// Engine disabled, by the fleet-wide master switch ("suspended") or by
	// removal from this host's assignment ("disabled"). The non-bundle /auth
	// path and the /sync/bootstrap path both synthesize those statuses from
	// the 403; the Message sniff below remains for a body folded into an
	// offline sentinel. Either way this is a reachable policy refusal and must
	// never fall through to the offline launch-from-cache path.
	if scope, disabled := engineDisabledScope(resp); disabled {
		d.Status = AuthStatusDisabled
		if scope == config.EngineDisabledScopeFleet {
			d.Status = AuthStatusSuspended
		}
		d.Reason = config.EngineDisabledMessage(config.EngineCodex, scope)
		return d
	}
	// The bootstrap store gate can reject the exact local candidate even when
	// no verified canonical exists to return. This is provider evidence about
	// the local bytes, so freshness must not rescue them. The separate signal
	// intentionally grants no authority to overwrite local auth.
	if resp.CandidateCredentialRejected {
		d.Status = "credential_rejected"
		d.Reason = "Local Codex credentials failed live verification. Re-authenticate with `codex login`, then re-run cdx."
		d.VerificationFailed = true
		return d
	}

	// Live launch-gate proof: when the server reached the provider and the
	// canonical credentials did NOT authenticate, refuse the managed launch
	// instead of dropping the user into a raw "refresh token already used" /
	// "Please log out and sign in again" error inside Codex. The server only
	// emits "failed" when the runner reached the provider, so a local cached
	// fallback would fail too — re-login is the only fix. VerificationFailed is
	// the typed signal lifecycle.needsInteractiveAuthRecovery keys off of to
	// open the interactive `codex login` recovery, rather than matching on
	// this prose.
	if strings.EqualFold(strings.TrimSpace(resp.VerificationState), "failed") {
		// The server compared the submitted candidate against the failed
		// canonical and reported they are different credentials. That identity
		// proof beats the last_refresh heuristic below: the failed verdict
		// demonstrably does not describe the local file, so a fresh, structurally
		// usable auth.json may launch instead of forcing an interactive
		// `codex login`. A nil verdict (no comparison made) or true (the local
		// credential IS the one that failed) leaves the refusal untouched.
		if failedCanonicalExcludesLocal(resp, localAuthPath, hostSecure, probe) {
			d.Allowed = true
			d.LocalUsable = true
			d.Reason = "Fleet credentials failed verification; local auth.json is a different credential."
			return d
		}
		// The failed verdict is about the SERVER's canonical blob. When the
		// local auth.json is strictly newer (a fresh `codex login` the
		// orchestrator has not adopted yet — e.g. the runner outage gated the
		// store), the verdict does not apply to it: launch with the local file
		// instead of bricking the very host that just re-authenticated. The
		// stale-local case is unaffected — an orchestrator-written file carries
		// the canonical's own last_refresh, which is never newer than itself.
		if localNewerThanCanonical(resp, localAuthPath, probe) {
			d.Allowed = true
			d.LocalUsable = true
			d.Reason = "Fleet credentials failed verification; using newer local auth.json."
			return d
		}
		d.Reason = "Codex credentials failed live verification (login expired). Re-authenticate with `codex login`, then re-run cdx."
		d.VerificationFailed = true
		return d
	}

	switch status {
	case "valid", "current", "ok", "unchanged", "updated", "outdated":
		d.Allowed = true
		return d

	case "missing", "upload_required":
		// Caller (lifecycle.Run) is expected to read local auth and upload
		// via /sync/bootstrap auth_candidate. Launch allowed informationally.
		d.Allowed = true
		d.Reason = "Local auth missing or upload required; will upload."
		return d

	case "invalid":
		d.Reason = "Invalid API key; download a fresh wrapper or rotate the key."
		return d

	case "insecure":
		d.NeedsApprovalPoll = true
		d.Reason = "Insecure host approval pending; open the host window in the admin dashboard."
		return d

	case "insecure-denied":
		d.Reason = "Insecure host approval denied; re-run or open the host window."
		return d

	case "concurrent":
		// Read-only mode: another instance holds the lock. Launch is only
		// allowed if the local file is structurally usable so Codex doesn't
		// crash mid-boot looking for tokens.
		if localAuthPath != "" && probe.IsValid != nil && probe.IsValid(localAuthPath) {
			d.Allowed = true
			d.LocalUsable = true
			return d
		}
		d.Reason = "Active cdx run detected and local auth.json is invalid or absent."
		return d

	case "offline", "":
		// Offline branch: network/timeout error during AuthRetrieve. Allow
		// launch from cached auth as long as the file is fresh per windows.
		// Secure hosts stretch to 7d (legacy MAX_LOCAL_AUTH_RECENT_SECONDS).
		if localAuthPath == "" || probe.IsFresh == nil {
			d.Reason = "Auth API offline and no cached auth.json."
			return d
		}
		fresh, _ := probe.IsFresh(localAuthPath, MaxLocalAuthAge)
		if fresh {
			d.Allowed = true
			d.LocalUsable = true
			d.Reason = "API offline; using cached auth.json."
			return d
		}
		if hostSecure {
			fresh7, _ := probe.IsFresh(localAuthPath, MaxLocalAuthRecent)
			if fresh7 {
				d.Allowed = true
				d.LocalUsable = true
				d.Reason = "API offline; secure host using cached auth.json."
				return d
			}
		}
		d.Reason = "API offline and cached auth.json older than allowed window."
		return d

	case "error":
		// Server-side processing error (e.g. runner verification gate). Treat
		// like offline: fall back to local credentials if fresh, else refuse.
		if localAuthPath != "" && probe.IsFresh != nil {
			fresh, _ := probe.IsFresh(localAuthPath, MaxLocalAuthAge)
			if fresh {
				d.Allowed = true
				d.LocalUsable = true
				d.Reason = "Server error; using cached auth.json."
				return d
			}
		}
		msg := resp.Message
		if msg == "" {
			msg = "server returned an error"
		}
		d.Reason = "Auth server error: " + msg + "; no usable cached credentials."
		return d
	}

	// Unrecognised status — refuse with a stable message rather than letting
	// it through (a future server-side status change should be a deliberate
	// wrapper update, not a silent launch).
	d.Reason = "Unknown auth status " + status + "; refusing to start Codex."
	return d
}

// failedCanonicalExcludesLocal reports whether the server explicitly proved the
// local credential is not the one whose verification failed, AND the on-disk
// auth.json is structurally usable and still inside the cached-auth window
// (secure hosts stretch to 7d, as everywhere else).
func failedCanonicalExcludesLocal(resp *AuthRetrieveResponse, localAuthPath string, hostSecure bool, probe LocalAuthProbe) bool {
	if resp.CandidateMatchesFailedHead == nil || *resp.CandidateMatchesFailedHead {
		return false
	}
	if localAuthPath == "" || probe.IsValid == nil || !probe.IsValid(localAuthPath) {
		return false
	}
	return localAuthFresh(localAuthPath, hostSecure, probe)
}

// localAuthFresh applies the standard cached-auth windows to the local file.
func localAuthFresh(localAuthPath string, hostSecure bool, probe LocalAuthProbe) bool {
	if probe.IsFresh == nil {
		return false
	}
	if fresh, err := probe.IsFresh(localAuthPath, MaxLocalAuthAge); err == nil && fresh {
		return true
	}
	if hostSecure {
		fresh, err := probe.IsFresh(localAuthPath, MaxLocalAuthRecent)
		return err == nil && fresh
	}
	return false
}

// localNewerThanCanonical reports whether the on-disk auth.json is structurally
// usable AND strictly fresher than the server's canonical last_refresh. When
// the server did not advertise a parseable canonical stamp, a valid local file
// wins (there is nothing proving the canonical is newer).
func localNewerThanCanonical(resp *AuthRetrieveResponse, localAuthPath string, probe LocalAuthProbe) bool {
	if localAuthPath == "" || probe.IsValid == nil || probe.LastRefresh == nil {
		return false
	}
	if !probe.IsValid(localAuthPath) {
		return false
	}
	localT, err := probe.LastRefresh(localAuthPath)
	if err != nil {
		return false
	}
	canonicalT, ok := parseCanonicalRefresh(resp.CanonicalLastRefresh)
	if !ok {
		return true
	}
	return localT.After(canonicalT)
}

// parseCanonicalRefresh parses the server's canonical_last_refresh stamp.
func parseCanonicalRefresh(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

// ApplyConcurrent adjusts a base decision for a sync-paused secondary run.
// Auth freshness stays active even though managed resource/update writes pause.
// It NEVER upgrades a refusal to a launch; it only refuses an otherwise-allowed
// launch when the current on-disk auth.json is not structurally usable, since
// Codex would otherwise boot without tokens. This is what makes
// the spec's refusal real: "Lock held by another PID with invalid local auth →
// refuse" (previously unreachable, because the local lock state was never mapped
// onto the decision).
func ApplyConcurrent(dec AuthDecision, localAuthPath string, probe LocalAuthProbe) AuthDecision {
	if !dec.Allowed {
		return dec
	}
	if localAuthPath != "" && probe.IsValid != nil && probe.IsValid(localAuthPath) {
		dec.LocalUsable = true
		return dec
	}
	dec.Allowed = false
	dec.Reason = "Active cdx run detected and local auth.json is invalid or absent."
	return dec
}

// engineDisabledScope reports whether resp carries an engine_disabled refusal
// and its scope. The typed statuses win; a raw 403 body folded into Message
// (an offline sentinel built from the transport error) is sniffed as a
// fallback, and a body without a scope keeps its historical host meaning.
func engineDisabledScope(resp *AuthRetrieveResponse) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(resp.Status)) {
	case AuthStatusSuspended:
		return config.EngineDisabledScopeFleet, true
	case AuthStatusDisabled:
		return config.EngineDisabledScopeHost, true
	}
	message := resp.Message
	if !strings.Contains(strings.ToLower(message), "engine_disabled") {
		return "", false
	}
	if start := strings.Index(message, "{"); start >= 0 {
		if scope := parseErrorScope([]byte(message[start:])); scope == config.EngineDisabledScopeFleet {
			return config.EngineDisabledScopeFleet, true
		}
	}
	compact := strings.Join(strings.Fields(strings.ToLower(message)), "")
	if strings.Contains(compact, `"scope":"fleet"`) {
		return config.EngineDisabledScopeFleet, true
	}
	return config.EngineDisabledScopeHost, true
}
