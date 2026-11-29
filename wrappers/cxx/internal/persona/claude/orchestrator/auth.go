package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaemulation"
)

// AuthRetrieveResponse mirrors POST /auth?engine=claude. The orchestrator may
// add fields freely; unknown fields are tolerated.
type AuthRetrieveResponse struct {
	QuotaSnapshot  *quotaemulation.Snapshot `json:"quota_snapshot,omitempty"`
	QuotaUnlimited bool                     `json:"quota_unlimited,omitempty"`
	AccountID      int64                    `json:"account_id,omitempty"`
	AccountPool    bool                     `json:"account_pool,omitempty"`
	QuotaAdvice    *quotaadvice.Comparison  `json:"quota_advice,omitempty"`
	// QuotaPool is present when the engine's pool has more than one account.
	QuotaPool *QuotaPool `json:"quota_pool,omitempty"`
	// AccountSwitch is the pending live switch of a request that carried a
	// session; it is shown on the card only. Binding fences stay with the
	// account pool observer (binding_generation is deliberately not decoded,
	// so a relayed answer never feeds it), and omitempty keeps a relay from
	// inventing a null directive.
	AccountSwitch *accountpool.SwitchDirective `json:"account_switch,omitempty"`
	// PresentedAccountID names the account whose login the request's digest
	// is, when that is another account than the one the answer is for.
	PresentedAccountID int64 `json:"presented_account_id,omitempty"`
	// AccountLabel and AccountCreated come with a store answer: the label of
	// the account the server filed the candidate under, and whether that
	// upload enrolled it as a new account.
	AccountLabel   string `json:"account_label,omitempty"`
	AccountCreated bool   `json:"account_created,omitempty"`

	Status                      string               `json:"status"`
	Action                      string               `json:"action,omitempty"`
	Message                     string               `json:"message,omitempty"`
	Digest                      string               `json:"digest,omitempty"`
	CanonicalDigest             string               `json:"canonical_digest,omitempty"`
	CanonicalLastRefresh        string               `json:"canonical_last_refresh,omitempty"`
	CanonicalGeneration         int64                `json:"canonical_generation,omitempty"`
	CandidateResult             string               `json:"candidate_result,omitempty"`
	Auth                        json.RawMessage      `json:"auth,omitempty"`
	APICalls                    int64                `json:"api_calls,omitempty"`
	Versions                    *VersionSummary      `json:"versions,omitempty"`
	Host                        *HostInfo            `json:"host,omitempty"`
	QuotaHardFail               bool                 `json:"quota_hard_fail,omitempty"`
	QuotaLimitPercent           *int                 `json:"quota_limit_percent,omitempty"`
	ClaudeUsage                 *ClaudeUsageSnapshot `json:"claude_usage,omitempty"`
	Engine                      string               `json:"engine,omitempty"`
	VerificationState           string               `json:"verification_state,omitempty"`
	RunnerApplied               bool                 `json:"runner_applied,omitempty"`
	RunnerSkippedReason         string               `json:"runner_skipped_reason,omitempty"`
	CandidateRejectedDefinitive bool                 `json:"candidate_rejected_definitive,omitempty"`
	CandidateCredentialRejected bool                 `json:"candidate_credential_rejected,omitempty"`
	CandidateMatchesFailedHead  *bool                `json:"candidate_matches_failed_canonical,omitempty"`
	// RejectedCanonicalResult answers a `rejected_canonical` report: applied,
	// already_failed, stale or declined. Absent: a server that predates it.
	RejectedCanonicalResult string `json:"rejected_canonical_result,omitempty"`
}

// RejectedCanonicalReport is the `rejected_canonical` request field: the exact
// canonical generation the wrapper installed, which Claude Code could not
// refresh (claude.PendingRejectedCanonical). It carries no token.
type RejectedCanonicalReport struct {
	Digest      string `json:"digest"`
	LastRefresh string `json:"last_refresh,omitempty"`
	AccountUUID string `json:"account_uuid,omitempty"`
	Reason      string `json:"reason"`
}

// RejectedCanonicalAnswered reports a server answer that settles the report
// for that generation: it failed the head now or before, or the head had
// already moved on. Declined and absent answers leave it pending.
func (r *AuthRetrieveResponse) RejectedCanonicalAnswered() bool {
	if r == nil {
		return false
	}
	switch r.RejectedCanonicalResult {
	case "applied", "already_failed", "stale":
		return true
	default:
		return false
	}
}

// PresentedOtherAccount reports a server-identified login from a different
// account than the canonical credentials in this response.
func (r *AuthRetrieveResponse) PresentedOtherAccount() bool {
	return r != nil && r.PresentedAccountID > 0 && r.AccountID > 0 && r.PresentedAccountID != r.AccountID
}

// HostSecurity reports API-authoritative host security when present. Insecure
// approval statuses are themselves authoritative even when the compact error
// response omits the host object.
func (r *AuthRetrieveResponse) HostSecurity() (secure bool, known bool) {
	if r == nil {
		return false, false
	}
	if r.Host != nil {
		return r.Host.Secure, true
	}
	switch strings.ToLower(strings.TrimSpace(r.Status)) {
	case "insecure", "insecure-denied", "insecure_pending", "insecure_denied":
		return false, true
	default:
		return false, false
	}
}

// AuthCandidateAccepted reports whether the server accepted the exact auth
// candidate carried by an AuthStore or /sync/bootstrap request. In particular,
// an "outdated" response is a successful arbitration response but does not
// acknowledge the candidate: its canonical auth won instead.
func (r *AuthRetrieveResponse) AuthCandidateAccepted() bool {
	if r == nil ||
		r.CandidateRejectedDefinitive ||
		r.CandidateCredentialRejected ||
		!strings.EqualFold(strings.TrimSpace(r.VerificationState), "verified") {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(r.Status)) {
	case "valid", "updated", "current", "ok", "unchanged":
		return true
	default:
		return false
	}
}

type VersionSummary struct {
	ClientVersion             *string `json:"client_version"`
	ClientVersionOverride     *string `json:"client_version_override"`
	ClientVersionEnforceExact bool    `json:"client_version_enforce_exact"`
	WrapperVersion            *string `json:"wrapper_version"`
	WrapperSHA256             *string `json:"wrapper_sha256"`
	WrapperURL                *string `json:"wrapper_url"`
	RunnerState               *string `json:"runner_state"`
	APIDisabled               bool    `json:"api_disabled"`
	AutoUpdateEnabled         bool    `json:"auto_update_enabled"`
	CdxSilent                 bool    `json:"cdx_silent"`
	ClxSilent                 bool    `json:"clx_silent"`
	InstallationID            *string `json:"installation_id"`
	Engine                    string  `json:"engine,omitempty"`
}

type HostInfo struct {
	FQDN                 string   `json:"fqdn"`
	Status               string   `json:"status"`
	ClaudeLastRefresh    string   `json:"claude_last_refresh,omitempty"`
	UpdatedAt            string   `json:"updated_at,omitempty"`
	ExpiresAt            string   `json:"expires_at,omitempty"`
	ClaudeClientVersion  string   `json:"claude_client_version,omitempty"`
	ClaudeWrapperVersion string   `json:"claude_wrapper_version,omitempty"`
	APICalls             int64    `json:"api_calls,omitempty"`
	Secure               bool     `json:"secure"`
	Vip                  bool     `json:"vip,omitempty"`
	ClaudeModelOverride  string   `json:"claude_model_override,omitempty"`
	ReasoningEffort      string   `json:"claude_reasoning_effort_override,omitempty"`
	AutoUpdateOverride   *bool    `json:"auto_update_override,omitempty"`
	LastCronCheck        string   `json:"last_cron_check,omitempty"`
	Engines              string   `json:"engines,omitempty"`
	EnginesList          []string `json:"engines_list,omitempty"`
	// FleetDisabledEngines is the fleet-wide engine master switch state.
	// Nil means an older server that does not report it; an empty list means
	// nothing is suspended. Engines/EnginesList stay the host assignment.
	FleetDisabledEngines []string `json:"fleet_disabled_engines,omitempty"`
}

func (c *Client) AuthRetrieve(ctx context.Context, digest string) (*AuthRetrieveResponse, error) {
	return c.AuthRetrieveReporting(ctx, digest, nil)
}

// AuthRetrieveReporting is AuthRetrieve carrying a rejected-canonical report.
// The server settles the report before it answers, so the answer already
// reflects a head it failed.
func (c *Client) AuthRetrieveReporting(ctx context.Context, digest string, rejected *RejectedCanonicalReport) (*AuthRetrieveResponse, error) {
	if c.Pool == nil {
		c.Pool = c.loadAccountPool()
	}
	body := map[string]any{
		"command": "retrieve",
		"engine":  "claude",
	}
	if digest != "" {
		body["digest"] = digest
	}
	if rejected != nil {
		body["rejected_canonical"] = rejected
	}
	out := &AuthRetrieveResponse{}
	if err := c.JSON(ctx, http.MethodPost, "/auth", body, out, 1); err != nil {
		// An insecure host awaiting (or refused) operator approval answers with
		// 423/403, not a transport failure. Surface it as the corresponding auth
		// status so the launch gate enters the approval poll instead of treating
		// a live API as "offline".
		if st := InsecureStatusFromError(err); st != "" {
			return &AuthRetrieveResponse{Status: st}, nil
		}
		// engine_disabled is a reachable policy refusal, never an outage: the
		// fleet scope is the administrator's master switch (pause, keep local
		// state) and the host scope is removal from this host's assignment.
		switch EngineDisabledStatusFromError(err) {
		case AuthStatusSuspended:
			return &AuthRetrieveResponse{Status: AuthStatusSuspended, Message: "engine disabled fleet-wide"}, nil
		case AuthStatusDisabled:
			return &AuthRetrieveResponse{Status: AuthStatusDisabled, Message: "engine disabled for this host"}, nil
		}
		return nil, err
	}
	if out.Status == "error" {
		return out, fmt.Errorf("auth retrieve: %s", out.Message)
	}
	return out, nil
}

func (c *Client) AuthStore(ctx context.Context, payload json.RawMessage) (*AuthRetrieveResponse, error) {
	body := map[string]any{
		"command": "store",
		"engine":  "claude",
		"auth":    payload,
	}
	out := &AuthRetrieveResponse{}
	if err := c.JSON(ctx, http.MethodPost, "/auth", body, out, 1); err != nil {
		return nil, err
	}
	if out.Status == "error" {
		return out, errors.New(out.Message)
	}
	status := strings.ToLower(strings.TrimSpace(out.Status))
	switch status {
	case "updated", "valid":
		return out, nil
	case "outdated":
		// A concurrent/newer canonical won server-side arbitration. This is a
		// successful store outcome only when the server returns that authoritative
		// auth for generation-guarded local application.
		if len(out.Auth) > 0 && out.CanonicalDigest != "" && out.CanonicalLastRefresh != "" {
			return out, nil
		}
	}
	{
		reason := out.Message
		if reason == "" {
			reason = out.Action
		}
		if reason == "" {
			reason = "server did not accept uploaded auth"
		}
		return out, fmt.Errorf("auth store not accepted: status=%s reason=%s", out.Status, reason)
	}
}

// IsDefinitiveAuthCandidateRejection recognizes only validation-shaped store
// failures. Security policy, approval, installation, and rate-limit 4xx
// responses do not prove that the candidate credential itself is bad.
func IsDefinitiveAuthCandidateRejection(err error) bool {
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) {
		return false
	}
	code := strings.ToLower(strings.TrimSpace(httpErr.Code))
	if httpErr.StatusCode == http.StatusUnprocessableEntity {
		return code == "" || code == "validation_failed"
	}
	return httpErr.StatusCode == http.StatusBadRequest && code == "validation_failed"
}

// IsUnsafeRunnerUpdatedAuthError identifies the fail-closed case where the
// runner rotated/changed credentials but returned unusable replacement bytes.
// Reusing the pre-refresh token or starting another login loop is unsafe.
func IsUnsafeRunnerUpdatedAuthError(err error) bool {
	var httpErr *HTTPError
	return errors.As(err, &httpErr) && httpErr.Code == "runner_updated_auth_invalid"
}

// CheckAuthStatus runs /auth retrieve and returns just the lower-cased
// status + a free-form reason string. Used by ui.PollApproval as the polling
// callback (the UI package does not depend on this concrete client type;
// PollApproval takes a minimal interface).
func (c *Client) CheckAuthStatus(ctx context.Context) (string, string, error) {
	resp, err := c.AuthRetrieve(ctx, "")
	if err != nil {
		return "", "", err
	}
	reason := resp.Message
	if reason == "" {
		reason = resp.Action
	}
	return strings.ToLower(strings.TrimSpace(resp.Status)), reason, nil
}

type SyncStatus struct {
	Status string         `json:"status"`
	Data   map[string]any `json:"data,omitempty"`
}

func (c *Client) SyncStatus(ctx context.Context) (*SyncStatus, error) {
	out := &SyncStatus{}
	if err := c.JSON(ctx, http.MethodPost, "/sync/status", map[string]any{"engine": "claude"}, out, 1); err != nil {
		return nil, err
	}
	return out, nil
}

// SyncBootstrap is implemented in bundle.go (typed request + response).

// QuotaPool is the pool-wide quota view of /auth and /sync/bootstrap
// (shared with every persona; see internal/poolview).
type QuotaPool = poolview.QuotaPool

// PoolRecommendation: action is continue, switch or pause. pause means the
// whole pool is at its limit; the others mean work can go on.
type PoolRecommendation = poolview.Recommendation

// AuthEnrollResponse is the store answer for an explicit additional-account
// login (`enroll: true`).
type AuthEnrollResponse struct {
	Status            string `json:"status"`
	Message           string `json:"message,omitempty"`
	AccountID         int64  `json:"account_id"`
	AccountLabel      string `json:"account_label"`
	AccountCreated    bool   `json:"account_created"`
	VerificationState string `json:"verification_state,omitempty"`
}

// AuthEnroll uploads credentials from an isolated login as a new or updated
// pool account. It deliberately bypasses the account pool: no session or
// account id is sent, and the response never rebinds the host's ~/.claude.
func (c *Client) AuthEnroll(ctx context.Context, payload json.RawMessage) (*AuthEnrollResponse, error) {
	body, err := json.Marshal(map[string]any{"command": "store", "engine": "claude", "auth": payload, "enroll": true})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPost, c.BaseURL+"/auth", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.Do(ctx, req, 0)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return nil, &HTTPError{StatusCode: resp.StatusCode, Code: parseErrorCode(raw), Scope: parseErrorScope(raw), Method: http.MethodPost, Path: "/auth", Body: strings.TrimSpace(string(raw))}
	}
	raw, err := httpguard.ReadLimit(resp.Body, httpguard.MaxJSONBytes)
	if err != nil {
		return nil, err
	}
	out := &AuthEnrollResponse{}
	if err := json.Unmarshal(raw, out); err != nil {
		return nil, err
	}
	if out.Status == "error" {
		return out, errors.New(out.Message)
	}
	if out.AccountID <= 0 {
		return out, fmt.Errorf("server did not assign an account (status %q)", out.Status)
	}
	return out, nil
}

// ServerMessage extracts the human sentence from an orchestrator error body.
func (e *HTTPError) ServerMessage() string {
	var env struct {
		Message string `json:"message"`
		Error   any    `json:"error"`
	}
	if json.Unmarshal([]byte(e.Body), &env) == nil {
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
	return e.Error()
}
