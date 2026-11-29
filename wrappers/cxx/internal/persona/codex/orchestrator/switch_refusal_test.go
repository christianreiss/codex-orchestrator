package orchestrator

import (
	"net/http"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
)

// Grok and Kimi commit switches through this client. Its HTTPError carried
// no ErrorCode, so accountpool never recognised a refusal and retried it.
func TestSwitchRefusalsOfThisClientAreRecognised(t *testing.T) {
	for _, tc := range []struct {
		err  *HTTPError
		want bool
	}{
		{&HTTPError{StatusCode: http.StatusConflict, Code: "account_switch_target_unproven"}, true},
		{&HTTPError{StatusCode: http.StatusConflict, Code: "account_switch_target_unavailable"}, true},
		{&HTTPError{StatusCode: http.StatusUnauthorized, Code: "invalid_api_key"}, true},
		{&HTTPError{StatusCode: http.StatusConflict, Code: "account_switch_pause_over"}, false},
		{&HTTPError{StatusCode: http.StatusBadGateway}, false},
	} {
		if got := accountpool.SwitchCommitFinal(tc.err); got != tc.want {
			t.Errorf("%d %s: final=%v, want %v", tc.err.StatusCode, tc.err.Code, got, tc.want)
		}
	}
}
