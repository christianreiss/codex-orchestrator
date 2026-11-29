package agentbus

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"

	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grok"
)

// ErrGrokBearerUnsupported: the private leader cannot be asked which bearer
// it serves (it refused the method, or answered in a shape this wrapper does
// not know). Not a "no": nothing is known either way.
var ErrGrokBearerUnsupported = native.ErrLeaderBearerUnsupported

// grokBearerMethod is the leader's auth extension (x.ai/auth/getBearerToken
// in the Grok Build source, `_`-prefixed on the ACP wire like
// _x.ai/sessions/list). Not yet observed against a released build
// (docs/reports/multi-account-grok.md, step 0 P12).
const grokBearerMethod = "_x.ai/auth/getBearerToken"

// grokBearerKeys are the result fields a bearer is looked for in.
var grokBearerKeys = []string{"token", "bearerToken", "bearer_token", "bearer", "accessToken", "access_token"}

// GrokLeaderBearerDigest asks the private leader at socket for the bearer its
// AuthManager serves right now and returns only its sha256 (the digest the
// orchestrator names a Grok access token by). The token itself never leaves
// this function. A separate passive connection, like GrokLeaderIdle. An
// error answer of the leader or an unknown result shape is
// ErrGrokBearerUnsupported; a connection failure is returned as it is.
func GrokLeaderBearerDigest(ctx context.Context, socket string) (string, error) {
	q, err := openGrokQueue(ctx, socket, "")
	if err != nil {
		return "", err
	}
	defer q.close()
	q.mu.Lock()
	var out any
	err = q.call(grokBearerMethod, map[string]any{}, &out)
	q.mu.Unlock()
	var refused *nativeRPCError
	if errors.As(err, &refused) {
		return "", ErrGrokBearerUnsupported
	}
	if err != nil {
		return "", err
	}
	token := grokBearerFrom(out, 0)
	if token == "" {
		return "", ErrGrokBearerUnsupported
	}
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:]), nil
}

// grokBearerFrom finds the bearer in a result: a bare string, one of
// grokBearerKeys, or the same inside a nested `result` object (ACP extension
// replies wrap their payload once more).
func grokBearerFrom(v any, depth int) string {
	switch value := v.(type) {
	case string:
		token := strings.TrimSpace(value)
		if len(token) > 7 && strings.EqualFold(token[:7], "bearer ") {
			token = strings.TrimSpace(token[7:])
		}
		return token
	case map[string]any:
		for _, key := range grokBearerKeys {
			if token, ok := value[key].(string); ok && strings.TrimSpace(token) != "" {
				return grokBearerFrom(token, depth)
			}
		}
		if nested, ok := value["result"]; ok && depth < 2 {
			return grokBearerFrom(nested, depth+1)
		}
	}
	return ""
}
