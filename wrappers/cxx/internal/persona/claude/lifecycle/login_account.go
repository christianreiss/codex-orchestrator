package lifecycle

import (
	"fmt"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// loginAccount is the provider account a sign-in on this host must use: the
// account the scope is bound to. Email comes from `quota_pool.accounts[]`
// (present only when the pool has more than one account); the lease and
// binding answers carry a label and an id only.
type loginAccount struct {
	ID    int64
	Label string
	Email string
	// Bound: ID is the scope's binding, not only the account an answer was for.
	Bound bool
}

// String renders "Private (#1, alice@example.com)"; the email is left out
// when unknown or when it is the label itself.
func (a loginAccount) String() string {
	if a.ID <= 0 {
		return ""
	}
	name := accountpool.AccountName(a.ID, a.Label)
	email := strings.TrimSpace(a.Email)
	if email == "" || strings.EqualFold(email, strings.TrimSpace(a.Label)) {
		return name
	}
	return strings.TrimSuffix(name, ")") + ", " + email + ")"
}

// SignInHint is the instruction shown wherever clx asks for a login.
func (a loginAccount) SignInHint() string {
	if a.ID <= 0 {
		return ""
	}
	return "Sign in as " + a.String() + "."
}

// expectedLoginAccount is the scope's bound account (the pool binding, else
// the account the last answer was for), named from the answer's pool view.
// Bound is false for the fallback: it names the account, but a host without
// a binding is not "bound" to it, so no mismatch is claimed against it.
func expectedLoginAccount(client *orchestrator.Client, resp *orchestrator.AuthRetrieveResponse) loginAccount {
	var out loginAccount
	if client != nil {
		out.ID, _ = client.Pool.Binding()
		out.Label = client.Pool.Label()
		out.Bound = out.ID > 0
	}
	if out.ID <= 0 && resp != nil {
		out.ID = resp.AccountID
	}
	if out.ID <= 0 {
		return loginAccount{}
	}
	return namedFromPool(out, resp)
}

// SignInHint is "Sign in as <label> (#<id>[, <email>])." for the account a
// login on this host must use, or empty when unknown (clx status).
func SignInHint(client *orchestrator.Client, resp *orchestrator.AuthRetrieveResponse) string {
	return expectedLoginAccount(client, resp).SignInHint()
}

// namedFromPool fills label and email of a from the answer's pool view.
func namedFromPool(a loginAccount, resp *orchestrator.AuthRetrieveResponse) loginAccount {
	if resp == nil || resp.QuotaPool == nil {
		return a
	}
	for _, entry := range resp.QuotaPool.Accounts {
		if entry.ID != a.ID {
			continue
		}
		if strings.TrimSpace(entry.Label) != "" {
			a.Label = entry.Label
		}
		if entry.Email != nil {
			a.Email = *entry.Email
		}
	}
	return a
}

// loginAccountMismatch: the login just uploaded belongs to another account
// than the one this host is bound to. The server filed it as that account's
// credentials; the scope is still bound to the expected one.
type loginAccountMismatch struct {
	SignedIn loginAccount
	Expected loginAccount
}

func (e *loginAccountMismatch) Error() string {
	return fmt.Sprintf("You signed in as %s, this host is bound to %s. Sign in again as %s, or ask the operator to move this host to %s.",
		e.SignedIn.String(), e.Expected.String(), e.Expected.String(), e.SignedIn.String())
}

// signedInOtherAccount compares the account a store answer filed the login
// under with the account expected before the upload (captured then: the
// answer itself can rebind the pool). Unknown ids on either side say nothing.
func signedInOtherAccount(expected loginAccount, resp *orchestrator.AuthRetrieveResponse) *loginAccountMismatch {
	if expected.ID <= 0 || !expected.Bound || resp == nil {
		return nil
	}
	signedIn := resp.AccountID
	if resp.PresentedAccountID > 0 {
		signedIn = resp.PresentedAccountID
	}
	if signedIn <= 0 || signedIn == expected.ID {
		return nil
	}
	return &loginAccountMismatch{SignedIn: namedFromPool(loginAccount{ID: signedIn, Bound: true}, resp), Expected: expected}
}
