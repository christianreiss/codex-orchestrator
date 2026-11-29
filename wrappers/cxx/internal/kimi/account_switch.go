package kimi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
)

// ErrSwitchCredentialChanged is SwitchApply's answer when the credentials file
// is no longer the one the supervisor confirmed (a native /login or /logout in
// the private home, or a readiness write that slipped in).
var ErrSwitchCredentialChanged = errors.New("Kimi credentials changed since the switch was prepared")

// Account is the provider account whose projection this runtime materialized
// (0 before Initialize).
func (r *Runtime) Account() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.account
}

// CredentialDigest is the access-token digest of the credentials file in the
// private home: the generation a switch CAS compares ("" when it is missing
// or not a Kimi credential).
func (r *Runtime) CredentialDigest() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.credentialDigestLocked()
}

func (r *Runtime) credentialDigestLocked() string {
	raw, err := os.ReadFile(r.AuthPath)
	if err != nil {
		return ""
	}
	var credential Credential
	if json.Unmarshal(raw, &credential) != nil || credential.Key == "" {
		return ""
	}
	return tokenDigest(credential.Key)
}

// LiveCompatible reports whether the running kimi-code process can adopt raw
// in place. kimi-code reads the credentials file on every request, but it
// computes X-Msh-Device-Id, base_url and the OAuth key once at start, so only
// a projection with the same device id, OAuth host and base URL may replace
// the file under a running process. Anything else needs a restart (`-S`).
func (r *Runtime) LiveCompatible(raw json.RawMessage) (bool, error) {
	envelope, _, err := nativeProjection(raw)
	if err != nil {
		return false, err
	}
	oauthHost, baseURL, _, err := runtimeAuth(envelope.OAuthHost, envelope.BaseURL)
	if err != nil {
		return false, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.deviceID != "" && envelope.DeviceID == r.deviceID && oauthHost == r.oauthHost && baseURL == r.baseURL, nil
}

// SwitchProjection is the projection a committed switch serves, in the shape
// the runtime validates.
func SwitchProjection(res *accountpool.LeaseResponse) *Projection {
	if res == nil {
		return nil
	}
	return &Projection{AccountID: res.AccountID, Auth: res.Auth, VerificationState: res.VerificationState, CanonicalGeneration: res.CanonicalGeneration, AccessTokenDigest: res.AccessTokenDigest, ExpiresAt: res.AccessExpiresAt}
}

// SwitchApply writes the projection of a committed account switch into the
// private home, only while the credentials file still has the expected
// access-token digest. It re-pins the runtime to the new account and starts
// its issuance record afresh (generations are per account). It returns the
// new access-token digest. The caller decides beforehand whether the native
// process may adopt the file in place (LiveCompatible) or must be stopped.
func (r *Runtime) SwitchApply(ctx context.Context, res *accountpool.LeaseResponse, expected string) (string, error) {
	projection := SwitchProjection(res)
	if projection == nil || projection.AccountID <= 0 {
		return "", errors.New("Kimi account switch carries no account")
	}
	credential, err := checkProjection(projection, nil)
	if err != nil {
		return "", err
	}
	if err := r.lock(ctx); err != nil {
		return "", err
	}
	defer r.mu.Unlock()
	if current := r.credentialDigestLocked(); current != expected {
		return "", ErrSwitchCredentialChanged
	}
	previous := r.issued
	r.issued = nil
	if err := r.Apply(projection.Auth, 0); err != nil {
		r.issued = previous
		return "", err
	}
	r.account = projection.AccountID
	r.record(credential, projection.CanonicalGeneration)
	return tokenDigest(credential.Key), nil
}

// BoundProjection retrieves the projection of the account the launch's lease
// is bound to now, without the runtime's account pin: a repair that brings
// the private home to an adopted binding writes it through SwitchApply.
func (r *Runtime) BoundProjection(ctx context.Context) (*accountpool.LeaseResponse, error) {
	var projection Projection
	if err := r.Client.JSON(ctx, http.MethodPost, "/auth", map[string]any{"engine": "kimi", "command": "retrieve"}, &projection, 0); err != nil {
		return nil, err
	}
	bound, _ := r.Pool.Binding()
	if bound <= 0 || projection.AccountID != bound {
		return nil, errors.New("Kimi auth response is not the bound account")
	}
	if _, err := checkProjection(&projection, nil); err != nil {
		return nil, err
	}
	return &accountpool.LeaseResponse{AccountID: projection.AccountID, AccountLabel: r.Pool.Label(), Auth: projection.Auth, VerificationState: projection.VerificationState, CanonicalGeneration: projection.CanonicalGeneration, AccessTokenDigest: projection.AccessTokenDigest, AccessExpiresAt: projection.ExpiresAt}, nil
}
