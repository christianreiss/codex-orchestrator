package orchestrator

import (
	"errors"
	"fmt"
	"testing"
)

// Grok and Kimi read account refusals through this client. The human sentence
// of an error body must be readable the way it is from clx's error, so the
// account tools and the adoption route check do not fall back to raw text.
func TestHTTPErrorExposesTheServerMessage(t *testing.T) {
	for _, tc := range []struct{ body, want string }{
		{`{"message":"Account is paused"}`, "Account is paused"},
		{`{"error":{"code":"x","message":"nested sentence"}}`, "nested sentence"},
		{`{"error":"plain sentence"}`, "plain sentence"},
		{`not json`, "POST /accounts -> 409: not json"},
	} {
		err := fmt.Errorf("switch: %w", &HTTPError{StatusCode: 409, Method: "POST", Path: "/accounts", Body: tc.body})
		var described interface{ ServerMessage() string }
		if !errors.As(err, &described) {
			t.Fatalf("%s: error carries no server message", tc.body)
		}
		if got := described.ServerMessage(); got != tc.want {
			t.Fatalf("%s: ServerMessage = %q, want %q", tc.body, got, tc.want)
		}
	}
}
