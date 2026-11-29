package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// filedLogin is what one session sync learned about whose login the local
// credentials file is. An in-session /login writes new credentials that the
// next sync uploads; the server files them under the provider account they
// belong to, which need not be the account the scope is bound to. The
// binding does not move with them (only a committed switch moves it).
type filedLogin struct {
	// bound is the scope's binding when the request was sent.
	bound int64
	// account is the account the server holds the local login under; 0 when
	// the answer said nothing about it.
	account int64
	// uploaded: account comes from an accepted upload of a new generation.
	uploaded bool
	resp     *orchestrator.AuthRetrieveResponse
}

// observeFiledLogin reads a verified session-sync answer. An accepted store
// names the account its candidate was filed under; a retrieve answered
// `valid` matched the local file to the answer's account, and a retrieve
// naming `presented_account_id` matched it to that one. Anything else
// (unverified, refused, an answer without an account) says nothing.
func observeFiledLogin(boundBefore int64, resp *orchestrator.AuthRetrieveResponse, attemptedUpload bool) filedLogin {
	out := filedLogin{bound: boundBefore, resp: resp}
	if resp == nil || !strings.EqualFold(strings.TrimSpace(resp.VerificationState), "verified") {
		return out
	}
	switch {
	case attemptedUpload:
		if resp.AuthCandidateAccepted() && resp.AccountID > 0 {
			out.account, out.uploaded = resp.AccountID, true
		}
	case resp.PresentedOtherAccount():
		out.account = resp.PresentedAccountID
	case strings.EqualFold(strings.TrimSpace(resp.Status), "valid") && resp.AccountID > 0:
		out.account = resp.AccountID
	}
	return out
}

// noticeLoginOfOtherAccount records whose login the local file is and, when
// an upload shows a sign-in with another account than the scope is bound
// to, tells the running sessions once. A rotation keeps the recorded
// account, so neither the bound account's rotation nor the other login's
// own rotation, nor a repeat of the same generation, says anything again.
// Without any record a pending repair means the file may still be the
// account the scope left (a switch whose write is outstanding), whose
// rotation is no sign-in either. generation is the pass's final generation,
// so a notice published earlier in the same pass cannot replace this one.
func noticeLoginOfOtherAccount(ctx context.Context, client *orchestrator.Client, logger *slog.Logger, seen filedLogin, generation claude.AuthGeneration) {
	if seen.account <= 0 || client == nil {
		return
	}
	// The record is read before and written after the notice, so a notice
	// that could not be published is tried again. A concurrent pass over the
	// same login at worst publishes the same generation, which the mailbox
	// drops.
	previous, err := claude.FiledAccount(ctx)
	if err != nil {
		if logger != nil {
			logger.Debug("Claude login account record unavailable", "err", err)
		}
		return
	}
	left := int64(0)
	if id, at, err := claude.LeftAccount(ctx); err == nil && id > 0 && time.Since(at) < leftAccountGrace {
		left = id
	}
	if otherAccountLogin(client, seen, previous, left, generation) {
		signedIn := namedFromPool(loginAccount{ID: seen.account, Label: seen.resp.AccountLabel, Bound: true}, seen.resp)
		bound := namedFromPool(loginAccount{ID: seen.bound, Label: client.Pool.Label(), Bound: true}, seen.resp)
		if err := authnotice.PublishDetail("claude", generation.Digest, otherAccountLoginNotice(signedIn, bound, seen.resp.AccountCreated)); err != nil {
			// The record stays behind, so the next pass tries again.
			if logger != nil {
				logger.Warn("Claude login notice unavailable", "err", err)
			}
			return
		}
		if logger != nil {
			logger.Warn("Claude login belongs to another account than this scope is bound to", "signed_in", seen.account, "bound", seen.bound)
		}
	}
	if _, err := claude.RecordFiledAccount(ctx, seen.account, generation.Digest, time.Now()); err != nil && logger != nil {
		logger.Debug("Claude login account not recorded", "err", err)
	}
}

// leftAccountGrace is how long after a live switch a login of the account
// it left counts as that account's late rotation (a refresh in flight when
// the switch was written mid-turn), not as a sign-in. The repair writes the
// bound account back either way.
const leftAccountGrace = 15 * time.Minute

// otherAccountLogin decides whether seen is a sign-in with another account
// than the scope is bound to that has not been told yet (previous: the
// account on record before this pass, 0 for none; left: the account a live
// switch moved the scope off within leftAccountGrace, 0 for none).
func otherAccountLogin(client *orchestrator.Client, seen filedLogin, previous, left int64, generation claude.AuthGeneration) bool {
	if !seen.uploaded || seen.bound <= 0 || seen.account == seen.bound || previous == seen.account || left == seen.account {
		return false
	}
	if previous == 0 && client.Pool.RepairPending() {
		return false
	}
	// A switch committed meanwhile is the turn gate's business.
	if current, _ := client.Pool.Binding(); current != seen.bound {
		return false
	}
	return generation.Exists && generation.Digest != ""
}

// otherAccountLoginNotice is the model-facing text after an in-session sign-in
// with another provider account than the scope is bound to.
func otherAccountLoginNotice(signedIn, bound loginAccount, created bool) string {
	stored := "The orchestrator stored this login as the credentials of " + signedIn.String()
	if created {
		stored = "The orchestrator did not know this Claude account yet and enrolled it as " + signedIn.String() + " with this login"
	}
	return fmt.Sprintf("Claude was signed in as %s on this host (/login), but this host's Claude sessions are bound to %s. %s; the sessions were not moved. "+
		"If the orchestrator holds a verified login for %s, clx writes it back over this login within seconds of the next sync, and the sessions continue as %s. "+
		"Otherwise they keep running on this login while the host stays bound to %s. "+
		"Tell the user: to work as %s, switch to it (account_switch tool, or `clx accounts use %d`); to stay on %s, run /login again and sign in as %s.",
		signedIn.String(), bound.String(), stored,
		bound.String(), bound.String(),
		bound.String(),
		signedIn.String(), signedIn.ID, bound.String(), bound.String())
}
