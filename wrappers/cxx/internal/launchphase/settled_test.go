package launchphase

import (
	"errors"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/wire"
)

func TestServerSettledLocalLogin(t *testing.T) {
	removed := &wire.HTTPError{StatusCode: 409, Code: "account_removed"}
	for _, tc := range []struct {
		name  string
		facts LoginFacts
		err   error
		want  bool
	}{
		{"nothing known", LoginFacts{}, nil, false},
		{"network error", LoginFacts{}, errors.New("dial"), false},
		{"other conflict", LoginFacts{}, &wire.HTTPError{StatusCode: 409, Code: "account_mismatch"}, false},
		{"accepted", LoginFacts{CandidateAccepted: true}, nil, true},
		{"other account", LoginFacts{PresentedOtherAccount: true}, nil, true},
		{"refused candidate", LoginFacts{CandidateRefused: true}, nil, true},
		{"refused upload", LoginFacts{UploadRefused: true}, errors.New("x"), true},
		{"account removed", LoginFacts{}, removed, true},
	} {
		if got := ServerSettledLocalLogin(tc.facts, tc.err); got != tc.want {
			t.Errorf("%s: %v", tc.name, got)
		}
	}
}

func TestUploadPendingError(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{nil, "upload pending: the local Codex login has not reached the orchestrator, and the assigned account's credentials would replace it; retry when the orchestrator accepts the upload (`cdx sync`), or sign in again with `cdx login`"},
		{errors.New("dial"), "upload pending: the local Codex login has not reached the orchestrator (the last upload attempt failed), and the assigned account's credentials would replace it; retry when the orchestrator accepts the upload (`cdx sync`), or sign in again with `cdx login`"},
		{&wire.HTTPError{StatusCode: 503, Code: "runner_unavailable", Body: `{"message":"secret detail"}`}, "upload pending: the local Codex login has not reached the orchestrator (the last upload attempt was answered 503 runner_unavailable), and the assigned account's credentials would replace it; retry when the orchestrator accepts the upload (`cdx sync`), or sign in again with `cdx login`"},
	} {
		err := UploadPendingError("Codex", "cdx sync", "cdx login", tc.err)
		if err.Error() != tc.want || (tc.err != nil && errors.Is(err, tc.err)) {
			t.Errorf("got %q", err)
		}
	}
}
