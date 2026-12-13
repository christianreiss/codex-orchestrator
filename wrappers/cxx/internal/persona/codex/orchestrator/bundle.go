// Package orchestrator — bundle.go contains the typed shape for the startup
// bundle endpoint (`/sync/bootstrap`) used by lifecycle.Run as the fast path.
// Server-side contract: api/src/routes/auth/index.ts:127-153.
//
// The bundle response carries the full auth payload plus the AGENTS/config
// bodies in a single round-trip, so a cold boot drops from three POSTs to one.
package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/memoryrouting"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/skillstore"
)

// BundleRequest is the POST body for /sync/bootstrap.
//
//   - Engine        — "codex" or "claude".
//   - IncludeAuth   — when true, the server inlines the auth retrieve result.
//   - AuthDigest    — SHA256 of the local auth.json; lets the server skip
//     re-sending an unchanged payload.
//   - AuthCandidate — optional local auth.json bytes that the wrapper offers
//     for upload when status is `missing`/`upload_required`.
//   - Agents/Config — local SHA256 digests for the matching docs.
type BundleRequest struct {
	AccountID int64  `json:"account_id,omitempty"`
	SessionID string `json:"session_id,omitempty"`
	// VersionProbe is local-only and runs only after a reachable server rejects
	// an unreported CLI version. Hidden/warm healthy boots never spawn a probe.
	VersionProbe  func(context.Context) string `json:"-"`
	Engine        string                       `json:"engine"`
	IncludeAuth   bool                         `json:"include_auth"`
	AuthDigest    string                       `json:"auth_digest,omitempty"`
	AuthCandidate json.RawMessage              `json:"auth_candidate,omitempty"`
	Agents        string                       `json:"agents,omitempty"`
	Config        string                       `json:"config,omitempty"`
	Home          string                       `json:"home,omitempty"`
	Username      string                       `json:"username,omitempty"`
	// Skills carries per-slug digests of the native on-disk skill store
	// so the server can omit unchanged bundles.
	Skills            map[string]string `json:"skills,omitempty"`
	CodexSkillEntries bool              `json:"codex_skill_entries,omitempty"`
	// IncludeContent false asks for the auth/host/version blocks only: a
	// warm-cache launch takes content from the communicator's primed scope.
	IncludeContent *bool `json:"include_content,omitempty"`
}

// BundleResponse matches the envelope returned by /sync/bootstrap. The auth
// block, when present, is the same shape as a standalone /auth retrieve.
//
// Note: the server never sets a top-level `host` key on this envelope — host
// info only ever arrives nested under Auth.Host (see auth.go's HostInfo).
// There is intentionally no Host field here; don't add one back without
// confirming the server side actually populates it.
type BundleResponse struct {
	MemoryRouting *memoryrouting.Bundle `json:"memory_routing,omitempty"`
	Status        string                `json:"status"`
	Reasons       []string              `json:"reasons,omitempty"`
	Auth          *AuthRetrieveResponse `json:"auth,omitempty"`
	Agents        json.RawMessage       `json:"agents,omitempty"`
	// UnchangedAgents is the digest of the served instructions when the host
	// already has them and Agents is empty.
	UnchangedAgents string          `json:"-"`
	Config          json.RawMessage `json:"config,omitempty"`
	// ConfigProfiles is the `profiles` list of the config block (Codex profile
	// sidecar files), read by unwrapResources before Config is flattened to its
	// body. Nil means the server sent none.
	ConfigProfiles []ConfigProfile `json:"-"`
	// Grok's TOML partial owns named paths while retaining user-authored settings.
	ConfigOwnedPaths []string          `json:"-"`
	Sessions         *FleetSessions    `json:"sessions,omitempty"`
	CodexSkills      []skillstore.Item `json:"codex_skills,omitempty"`
	// GrokSkills is the complete live skill set for Grok's native
	// ~/.grok/skills store. Nil means the server sent none (older server).
	KimiSkills []skillstore.Item `json:"kimi_skills"`
	GrokSkills []skillstore.Item `json:"grok_skills,omitempty"`
}

// FleetSessions is the historical response name for boot-screen sync activity
// derived server-side from the logs table. Nil-safe: older servers omit the
// block entirely and the wrapper renders nothing in that case.
//
//   - Now    — distinct hosts with managed sync activity in the last 30 minutes
//   - Today  — total managed sync attempts since the UTC day boundary
//   - Month  — total managed sync attempts since the UTC month boundary
type FleetSessions struct {
	Now   int64 `json:"now"`
	Today int64 `json:"today"`
	Month int64 `json:"month"`
}

// SyncBootstrap calls POST /sync/bootstrap with the typed payload above.
func (c *Client) SyncBootstrap(ctx context.Context, req BundleRequest) (*BundleResponse, error) {
	if req.Engine == "" {
		req.Engine = "codex"
	}
	var raw json.RawMessage
	err := c.JSON(ctx, http.MethodPost, "/sync/bootstrap", req, &raw, 2)
	var refusal *HTTPError
	if errors.As(err, &refusal) && refusal.StatusCode == 422 &&
		strings.Contains(refusal.Body, "observed unreported") && strings.Contains(refusal.Body, "CLI") && req.VersionProbe != nil {
		// Reconcile an already installed CLI once. This is not an update/install,
		// and the identical bootstrap body still passes all server validation.
		if version := strings.TrimSpace(req.VersionProbe(ctx)); version != "" && version != "unknown" {
			if reportErr := c.CronReport(ctx, CronReportRequest{Engine: req.Engine, ClientVersion: version}); reportErr != nil {
				return nil, errors.Join(err, reportErr)
			}
			err = c.JSON(ctx, http.MethodPost, "/sync/bootstrap", req, &raw, 2)
		}
	}
	if err != nil {
		return nil, err
	}
	out, err := decodeBundleResponse(raw)
	if err != nil {
		return nil, err
	}
	if err := out.unwrapResources(); err != nil {
		return nil, err
	}
	return out, nil
}

func decodeBundleResponse(raw json.RawMessage) (*BundleResponse, error) {
	var env struct {
		Status string          `json:"status"`
		Data   json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, err
	}

	body := raw
	if len(env.Data) > 0 && string(env.Data) != "null" {
		body = env.Data
	}

	out := &BundleResponse{}
	if err := json.Unmarshal(body, out); err != nil {
		return nil, err
	}
	if out.Status == "" {
		out.Status = env.Status
	}
	return out, nil
}

func (r *BundleResponse) unwrapResources() error {
	var document struct {
		Status string `json:"status"`
		SHA256 string `json:"sha256"`
	}
	if json.Unmarshal(r.Agents, &document) == nil && document.Status == "unchanged" {
		r.UnchangedAgents = document.SHA256
	}
	var err error
	r.Agents, err = resourceContent(r.Agents)
	if err != nil {
		return err
	}
	r.ConfigProfiles = profilesFromRaw(r.Config)
	var metadata struct {
		OwnedPaths []string `json:"owned_paths"`
	}
	if json.Unmarshal(r.Config, &metadata) == nil {
		r.ConfigOwnedPaths = metadata.OwnedPaths
	}
	r.Config, err = resourceContent(r.Config)
	if err != nil {
		return err
	}
	return nil
}
