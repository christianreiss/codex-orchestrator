package accountpool

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

// Native adoption reports (cxx 0.9.222).
//
// A committed switch moves the server's binding and the wrapper writes the
// new account's credentials, but neither proves that the native client runs
// on them: Claude Code rereads the file before its next request, a Codex
// app-server must restart and its thread reattach, Grok's leader must load
// its projection, Kimi must resume. Each engine reports the strongest signal
// it can observe with ReportAdopted; the server can then let a continuation
// wait for it.
//
// Wire contract (server 2026-11-29, docs/interface-api.md → Native adoption):
//
//	POST /auth/sessions/adopted
//	{engine, session_id, account_id, binding_generation, evidence?}
//
// binding_generation is a positive integer and evidence, when present, one
// lower-case word (`^[a-z][a-z_]{0,31}$`); anything else answers 422. A
// server without the route (404 "Route not found", or 405) is not asked
// again by this process: ReportAdopted then returns ErrAdoptedUnsupported,
// which callers treat as "nobody waits for it".

// ErrAdoptedUnsupported: the server has no adoption route.
var ErrAdoptedUnsupported = errors.New("server does not take native adoption reports")

// ErrAdoptedNoGeneration: the binding has no generation to name (a server
// without live switching), so there is nothing the server could wait for.
var ErrAdoptedNoGeneration = errors.New("no binding generation to report an adoption for")

var adoptionEvidencePattern = regexp.MustCompile(`^[a-z][a-z_]{0,31}$`)

// Adoption evidence values (what the engine observed).
const (
	// AdoptedRequest: a model request after the write carried the new
	// account (Claude: hook or statusline evidence after the rewrite).
	AdoptedRequest = "request"
	// AdoptedReload: the native client reread the credentials (Claude: the
	// file's mtime moved past the write and a request followed).
	AdoptedReload = "reload"
	// AdoptedReattach: the backend restarted and the thread reattached
	// (Codex app-server, Grok restart).
	AdoptedReattach = "reattach"
	// AdoptedPrincipal: the native leader confirmed the new principal or
	// generation (Grok).
	AdoptedPrincipal = "principal"
	// AdoptedResume: the native client resumed on the new device or
	// session (Kimi).
	AdoptedResume = "resume"
)

// ReportAdopted tells the server that this launch's native client
// demonstrably runs on accountID at bindingGeneration.
func (c *Context) ReportAdopted(ctx context.Context, client Client, accountID, bindingGeneration int64, evidence string) error {
	if c == nil || client == nil {
		return nil
	}
	c.mu.Lock()
	id, unsupported := c.SessionID, c.adoptedUnsupported
	c.mu.Unlock()
	if unsupported {
		return ErrAdoptedUnsupported
	}
	if id == "" || accountID <= 0 {
		return errors.New("no live session to report an adoption for")
	}
	if bindingGeneration < 1 {
		// The server refuses it (422); no continuation waits for it either.
		return ErrAdoptedNoGeneration
	}
	body := map[string]any{"engine": c.Engine, "session_id": id, "account_id": accountID, "binding_generation": bindingGeneration}
	if adoptionEvidencePattern.MatchString(evidence) {
		// Informational; a word the server cannot take is left out rather
		// than turning the report into a 422.
		body["evidence"] = evidence
	}
	err := client.JSON(ctx, http.MethodPost, "/auth/sessions/adopted", body, nil, 0)
	if err != nil && adoptedRouteMissing(err) {
		c.mu.Lock()
		c.adoptedUnsupported = true
		c.mu.Unlock()
		return ErrAdoptedUnsupported
	}
	return err
}

// AdoptedReportSettled reports whether a ReportAdopted result needs no
// retry: sent, a server without the route (nobody waits for it), or a
// refusal (4xx), which a repeat would only meet again.
func AdoptedReportSettled(err error) bool {
	if err == nil || errors.Is(err, ErrAdoptedUnsupported) || errors.Is(err, ErrAdoptedNoGeneration) {
		return true
	}
	var status interface{ HTTPStatus() int }
	return errors.As(err, &status) && status.HTTPStatus() >= http.StatusBadRequest && status.HTTPStatus() < http.StatusInternalServerError
}

// adoptedRouteMissing reports a server without the route at all, as opposed
// to one that answered "not found" for this session.
func adoptedRouteMissing(err error) bool {
	var status interface{ HTTPStatus() int }
	if !errors.As(err, &status) {
		return false
	}
	if status.HTTPStatus() == http.StatusMethodNotAllowed {
		return true
	}
	if status.HTTPStatus() != http.StatusNotFound {
		return false
	}
	var message interface{ ServerMessage() string }
	if errors.As(err, &message) {
		return strings.Contains(message.ServerMessage(), "Route not found")
	}
	// An error from outside the wire client carries no parsed message; its
	// text holds the response body.
	return strings.Contains(err.Error(), "Route not found")
}
