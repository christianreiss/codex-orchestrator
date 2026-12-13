package launchphase

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/wire"
)

// LoginFacts is what the persona's own classifiers say about the launch's
// local login: the /auth answer's verdict on the uploaded candidate and the
// classification of the failed upload, if any. The classifiers stay per
// persona because their wire contracts differ.
type LoginFacts struct {
	// CandidateAccepted: the server took the exact local generation.
	CandidateAccepted bool
	// PresentedOtherAccount: the local file is another account's login.
	PresentedOtherAccount bool
	// CandidateRefused: the server refused the candidate for good (definitive
	// rejection, rejected credential, or a match with the failed head).
	CandidateRefused bool
	// UploadRefused: the failed upload was a definitive rejection or the
	// runner's unusable rotated replacement.
	UploadRefused bool
}

// ServerSettledLocalLogin reports whether the server has settled the local
// login, so an account assignment may replace it: it holds it, knows it as
// another account's, refused it, or removed its account (409 account_removed
// on the upload). Otherwise the login exists only here and must not be
// overwritten.
func ServerSettledLocalLogin(facts LoginFacts, uploadErr error) bool {
	if facts.CandidateAccepted || facts.PresentedOtherAccount || facts.CandidateRefused || facts.UploadRefused {
		return true
	}
	var refused *wire.HTTPError
	return errors.As(uploadErr, &refused) && refused.StatusCode == http.StatusConflict && refused.Code == "account_removed"
}

// UploadPendingError refuses an account assignment over a local login that
// exists nowhere else. The failed upload is named by status and code only and
// is not wrapped: the refusal is this launch's own, not that HTTP answer.
// login names the login ("Claude"), syncCommand and loginCommand the commands
// that resolve it.
func UploadPendingError(login, syncCommand, loginCommand string, uploadErr error) error {
	detail := ""
	var refused *wire.HTTPError
	if errors.As(uploadErr, &refused) {
		detail = " (the last upload attempt was answered " + strings.TrimSpace(fmt.Sprintf("%d %s", refused.StatusCode, refused.Code)) + ")"
	} else if uploadErr != nil {
		detail = " (the last upload attempt failed)"
	}
	return errors.New("upload pending: the local " + login + " login has not reached the orchestrator" + detail + ", and the assigned account's credentials would replace it; retry when the orchestrator accepts the upload (`" + syncCommand + "`), or sign in again with `" + loginCommand + "`")
}
