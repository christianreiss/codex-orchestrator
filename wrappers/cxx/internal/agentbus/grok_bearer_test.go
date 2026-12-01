package agentbus

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"testing"
)

// grokBearerLeader answers one getBearerToken call with reply (a JSON-RPC
// response without id; nil result plus code: an error answer).
func grokBearerLeader(t *testing.T, reply map[string]any) string {
	t.Helper()
	socket := filepath.Join(socketFixtureDir(t), "leader.sock")
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		q := &grokQueue{conn: conn}
		if _, err := q.read(); err != nil {
			return
		}
		_ = q.write(map[string]any{"type": "registered"})
		frame, err := q.read()
		if err != nil {
			return
		}
		var request map[string]any
		_ = json.Unmarshal([]byte(stringArg(frame, "payload")), &request)
		if stringArg(request, "method") != grokBearerMethod {
			reply = map[string]any{"error": map[string]any{"code": -32601}}
		}
		response := map[string]any{"jsonrpc": "2.0", "id": request["id"]}
		for k, v := range reply {
			response[k] = v
		}
		raw, _ := json.Marshal(response)
		_ = q.write(map[string]any{"type": "acp", "payload": string(raw)})
	}()
	return socket
}

func TestGrokLeaderBearerDigestKeepsOnlyTheDigest(t *testing.T) {
	sum := sha256.Sum256([]byte("access-second"))
	want := hex.EncodeToString(sum[:])
	for _, tc := range []struct {
		name  string
		reply map[string]any
	}{
		{"nested", map[string]any{"result": map[string]any{"result": map[string]any{"token": "access-second"}}}},
		{"direct", map[string]any{"result": map[string]any{"bearerToken": "access-second"}}},
		{"bare string with scheme", map[string]any{"result": "Bearer access-second"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := GrokLeaderBearerDigest(context.Background(), grokBearerLeader(t, tc.reply))
			if err != nil || got != want {
				t.Fatalf("digest %q err %v", got, err)
			}
		})
	}
	for _, tc := range []struct {
		name  string
		reply map[string]any
	}{
		{"method refused", map[string]any{"error": map[string]any{"code": -32601, "message": "Method not found"}}},
		{"unknown shape", map[string]any{"result": map[string]any{"expiresAt": 1}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := GrokLeaderBearerDigest(context.Background(), grokBearerLeader(t, tc.reply)); !errors.Is(err, ErrGrokBearerUnsupported) {
				t.Fatalf("err %v", err)
			}
		})
	}
	if _, err := GrokLeaderBearerDigest(context.Background(), filepath.Join(t.TempDir(), "missing.sock")); err == nil || errors.Is(err, ErrGrokBearerUnsupported) {
		t.Fatalf("a missing leader is %v, not a transient failure", err)
	}
}
