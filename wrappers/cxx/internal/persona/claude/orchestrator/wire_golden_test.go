package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// The wire golden pins what clx sends and how it reads the answer: method,
// path, headers, body, the decoded result or error, and the binding the call
// leaves behind. It was written once from the code before the client moved to
// internal/wire; a difference means the move changed behaviour.

type wireGoldenRoute struct {
	status int
	body   string
}

type wireGoldenRecorder struct {
	t      *testing.T
	srv    *httptest.Server
	routes map[string][]wireGoldenRoute
	hits   map[string]int
	out    *bytes.Buffer
}

func newWireGoldenRecorder(t *testing.T) *wireGoldenRecorder {
	r := &wireGoldenRecorder{t: t, routes: map[string][]wireGoldenRoute{}, hits: map[string]int{}, out: &bytes.Buffer{}}
	r.srv = httptest.NewServer(http.HandlerFunc(r.serve))
	t.Cleanup(r.srv.Close)
	return r
}

func (r *wireGoldenRecorder) serve(w http.ResponseWriter, req *http.Request) {
	raw, _ := io.ReadAll(req.Body)
	keys := make([]string, 0, len(req.Header))
	for k := range req.Header {
		switch k {
		case "Accept-Encoding", "Content-Length":
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fmt.Fprintf(r.out, "> %s %s\n", req.Method, req.URL.RequestURI())
	for _, k := range keys {
		value := strings.Join(req.Header.Values(k), ",")
		if k == "X-Wrapper-Platform" && value == runtime.GOOS+"-"+runtime.GOARCH {
			value = "<platform>"
		}
		fmt.Fprintf(r.out, ">   %s: %s\n", k, value)
	}
	if len(raw) > 0 {
		fmt.Fprintf(r.out, ">   body %s\n", raw)
	}
	key := req.Method + " " + req.URL.Path
	answers := r.routes[key]
	if len(answers) == 0 {
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"code":"not_found"}`)
		return
	}
	i := r.hits[key]
	if i >= len(answers) {
		i = len(answers) - 1
	}
	r.hits[key]++
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(answers[i].status)
	_, _ = io.WriteString(w, answers[i].body)
}

func (r *wireGoldenRecorder) answer(method, path string, answers ...wireGoldenRoute) {
	r.routes[method+" "+path] = answers
	r.hits[method+" "+path] = 0
}

func (r *wireGoldenRecorder) result(name string, value any, err error, c *Client) {
	fmt.Fprintf(r.out, "= %s\n", name)
	if err != nil {
		fmt.Fprintf(r.out, "  error %q\n", err.Error())
		if he, ok := err.(interface{ HTTPStatus() int }); ok {
			fmt.Fprintf(r.out, "  status %d\n", he.HTTPStatus())
		}
		if he, ok := err.(interface{ ErrorCode() string }); ok {
			fmt.Fprintf(r.out, "  code %q\n", he.ErrorCode())
		}
	}
	if value != nil {
		raw, merr := json.Marshal(value)
		if merr != nil {
			r.t.Fatalf("%s: marshal: %v", name, merr)
		}
		fmt.Fprintf(r.out, "  value %s\n", raw)
	}
	loaded := c.loadAccountPool()
	id, session := loaded.Binding()
	fmt.Fprintf(r.out, "  binding %d %q\n", id, session)
	fmt.Fprintln(r.out)
}

func checkWireGolden(t *testing.T, got []byte) {
	t.Helper()
	path := filepath.Join("testdata", "wire.golden")
	if os.Getenv("CXX_WRITE_WIRE_GOLDEN") == "1" {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}
	if !bytes.Equal(want, got) {
		t.Fatalf("wire output differs from %s:\n--- got ---\n%s", path, got)
	}
}

func TestWireGolden(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	ctx := context.Background()
	r := newWireGoldenRecorder(t)
	c, err := New(Options{BaseURL: r.srv.URL, APIKey: "sk-claude-golden"})
	if err != nil {
		t.Fatal(err)
	}
	// The recorder runs on a random port; name it once so the golden is stable.
	r.out.Reset()

	auth := `{"status":"valid","account_id":8,"verification_state":"verified","auth":{"claudeAiOauth":{"accessToken":"a"}},"digest":"d1"}`

	r.answer("POST", "/auth", wireGoldenRoute{200, auth})
	got, err := c.AuthRetrieve(ctx, "d0")
	r.result("auth retrieve without pool, first answer binds", got, err, c)

	c.Pool = nil
	got, err = c.AuthStore(ctx, json.RawMessage(`{"claudeAiOauth":{"accessToken":"a"}}`))
	r.result("auth store without pool carries the binding", got, err, c)

	r.answer("POST", "/auth", wireGoldenRoute{http.StatusForbidden, `{"code":"engine_disabled","scope":"fleet","message":"off"}`})
	got, err = c.AuthRetrieve(ctx, "")
	r.result("auth retrieve fleet suspension", got, err, c)

	r.answer("POST", "/auth", wireGoldenRoute{http.StatusForbidden, `{"code":"engine_disabled","message":"off"}`})
	got, err = c.AuthRetrieve(ctx, "")
	r.result("auth retrieve host removal", got, err, c)

	r.answer("POST", "/auth", wireGoldenRoute{http.StatusLocked, `{"status":"error","code":"insecure_pending","message":"wait"}`})
	got, err = c.AuthRetrieve(ctx, "")
	r.result("auth retrieve insecure pending", got, err, c)

	r.answer("POST", "/auth", wireGoldenRoute{http.StatusUnprocessableEntity, `{"error":{"code":"candidate_rejected_definitive","scope":"Host","message":"no"}}`})
	got, err = c.AuthStore(ctx, json.RawMessage(`{"claudeAiOauth":{}}`))
	r.result("auth store nested error envelope", got, err, c)
	if err != nil {
		var he *HTTPError
		if ok := asHTTPError(err, &he); ok {
			fmt.Fprintf(r.out, "  operator %+v\n\n", he.OperatorHTTPResponse())
		}
	}

	r.answer("POST", "/sync/bootstrap", wireGoldenRoute{200, `{"status":"ok","data":{"auth":` + auth + `,"versions":{"client_version":"1.2.3"}}}`})
	bundle, err := c.SyncBootstrap(ctx, BundleRequest{IncludeAuth: true, AuthDigest: "d1", Home: "/home/u", Username: "u"})
	r.result("bootstrap with auth and a loaded binding", bundle, err, c)

	bundle, err = c.SyncBootstrap(ctx, BundleRequest{IncludeAuth: false, Home: "/home/u"})
	r.result("bootstrap without auth", bundle, err, c)

	c.Pool = c.loadAccountPool()
	c.Pool.SessionID = "live-session"
	bundle, err = c.SyncBootstrap(ctx, BundleRequest{IncludeAuth: true})
	r.result("bootstrap with auth and a leased pool", bundle, err, c)
	c.Pool = nil

	r.answer("POST", "/cron/check", wireGoldenRoute{200, `{"action":"update","client_version":"1.2.4","wrapper":{"action":"no_update","target_version":"","sha256":"","url":""}}`})
	check, err := c.CronCheck(ctx, CronCheckRequest{Engine: "claude", ClientVersion: "1.2.3", WrapperVersion: "0.9.1", Probe: true})
	r.result("cron check", check, err, c)

	r.answer("POST", "/cron/report", wireGoldenRoute{200, `{"status":"ok"}`})
	err = c.CronReport(ctx, CronReportRequest{Engine: "claude", ClientVersion: "1.2.3", WrapperVersion: "0.9.1"})
	r.result("cron report", nil, err, c)

	r.answer("GET", "/skills", wireGoldenRoute{200, `{"status":"ok","data":{"skills":[{"slug":"a","sha256":"x"}]}}`})
	skills, err := c.ListSkills(ctx)
	r.result("skills", skills, err, c)

	r.answer("POST", "/sync/status", wireGoldenRoute{http.StatusInternalServerError, `{"code":"boom"}`}, wireGoldenRoute{200, `{"status":"ok","data":{"x":1}}`})
	sync, err := c.SyncStatus(ctx)
	r.result("sync status retried after a server error", sync, err, c)

	r.answer("POST", "/sync/status", wireGoldenRoute{http.StatusBadGateway, `upstream`})
	sync, err = c.SyncStatus(ctx)
	r.result("sync status keeps failing", sync, err, c)

	var raw json.RawMessage
	err = c.Get(ctx, "/missing", &raw, 0)
	r.result("get unknown path", raw, err, c)

	skills, err = c.ListSkills(communicator.WithUnattended(ctx))
	r.result("unattended skills", skills, err, c)

	req, _ := http.NewRequest(http.MethodGet, "https://elsewhere.invalid/x", nil)
	_, err = c.Do(ctx, req, 0)
	r.result("request outside the origin", nil, err, c)

	checkWireGolden(t, bytes.ReplaceAll(r.out.Bytes(), []byte(r.srv.URL), []byte("<server>")))
}

func asHTTPError(err error, target **HTTPError) bool {
	for err != nil {
		if he, ok := err.(*HTTPError); ok {
			*target = he
			return true
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}
