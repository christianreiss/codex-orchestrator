package communicator

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// An owner built before /claude/banked-resets/report refuses it locally; the
// report then goes over direct HTTPS. A server 403 and any other path with the
// same refusal keep the owner's answer.
func TestNewerReportRouteBypassesAnOlderOwnersLocalRefusal(t *testing.T) {
	dir := testhome.SocketDir(t)
	serverVerdict := false
	socket := ownerSocket(t, dir, "o.sock", func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		if serverVerdict {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			w.Write([]byte(`{"status":"error","code":"engine_disabled","message":"Claude is switched off"}`))
			return
		}
		http.Error(w, routeForbidden, http.StatusForbidden)
	})
	base := "https://coco.example/api"
	ep := &endpoint{base: base, socket: socket}
	ep.once.Do(func() {})
	registry.Store(base, ep)
	t.Cleanup(func() { registry.Delete(base) })
	var direct []string
	transport := &Transport{Direct: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		body, _ := io.ReadAll(r.Body)
		direct = append(direct, r.Method+" "+r.URL.Path+" "+string(body))
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"status":"ok"}`))}, nil
	})}
	post := func(path string) *http.Response {
		t.Helper()
		req, _ := http.NewRequest("POST", "https://coco.example"+path, bytes.NewReader([]byte(`{"source":"session"}`)))
		res, err := transport.RoundTrip(req)
		if err != nil {
			t.Fatal(path, err)
		}
		return res
	}
	if res := post("/api/claude/banked-resets/report"); res.StatusCode != 200 {
		t.Fatal("report refused by an older owner not sent over direct HTTPS", res.StatusCode)
	}
	if len(direct) != 1 || direct[0] != `POST /api/claude/banked-resets/report {"source":"session"}` {
		t.Fatal("report body not replayed", direct)
	}
	res := post("/api/claude/usage/report")
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != 403 || strings.TrimSpace(string(raw)) != routeForbidden || len(direct) != 1 {
		t.Fatal("another managed path bypassed the owner", res.StatusCode, string(raw), direct)
	}
	serverVerdict = true
	res = post("/api/claude/banked-resets/report")
	raw, _ = io.ReadAll(res.Body)
	if res.StatusCode != 403 || !strings.Contains(string(raw), "engine_disabled") || len(direct) != 1 {
		t.Fatal("server verdict retried over direct HTTPS", res.StatusCode, string(raw), direct)
	}
}
