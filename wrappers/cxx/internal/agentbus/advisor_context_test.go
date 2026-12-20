//go:build !windows

package agentbus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

type advisorFixture struct {
	mu       sync.Mutex // bundles upload concurrently
	requests []recordedRequest
	uploads  map[string]string // bundle kind -> uploaded content
	paths    []string
	engines  []string
}

// advisorClient answers self, context/get and advisor/*; workspace is the
// checked-in cwd, nativeID the bound native session.
func (f *advisorFixture) client(nativeID, workspace string, askReply string) *sessionClient {
	return &sessionClient{id: "33333333-3333-4333-8333-333333333333", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		f.requests = append(f.requests, recordedRequest{path: req.URL.Path, body: body})
		reply := `{}`
		switch {
		case strings.HasSuffix(req.URL.Path, "/self"):
			reply = `{"engine":"claude","native_session_id":"` + nativeID + `","session_id":"33333333-3333-4333-8333-333333333333"}`
		case strings.HasSuffix(req.URL.Path, "/context/get"):
			encoded, _ := json.Marshal(map[string]any{"workspace": map[string]any{"cwd": workspace}})
			reply = string(encoded)
		case strings.Contains(req.URL.Path, "/advisor/"):
			reply = askReply
		}
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader([]byte(reply)))}, nil
	})}}
}

func (f *advisorFixture) stubUpload(t *testing.T, fail error) {
	t.Helper()
	previous := advisorContextUpload
	t.Cleanup(func() { advisorContextUpload = previous })
	f.uploads = map[string]string{}
	advisorContextUpload = func(ctx context.Context, engine, path string) (string, error) {
		raw, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		kind := strings.Split(filepath.Base(path), "-")[1]
		f.mu.Lock()
		defer f.mu.Unlock()
		f.uploads[kind], f.paths, f.engines = string(raw), append(f.paths, path), append(f.engines, engine)
		if fail != nil {
			return "", fail
		}
		return "transfer-" + kind, nil
	}
}

func (f *advisorFixture) ask(t *testing.T) recordedRequest {
	t.Helper()
	for _, r := range f.requests {
		if strings.HasSuffix(r.path, "/advisor/ask") {
			return r
		}
	}
	t.Fatalf("advisor/ask was not sent: %+v", f.requests)
	return recordedRequest{}
}

// advisorStores lays out a Claude transcript for headlessUUID and a git
// repository the session checked in with.
func advisorStores(t *testing.T) string {
	t.Helper()
	headlessStores(t)
	isolatedGit(t)
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", config.EngineClaude)
	home, _ := os.UserHomeDir()
	write(t, filepath.Join(home, ".claude", filepath.FromSlash(headlessTranscript(config.EngineClaude))), claudeFixture(t))
	repo := t.TempDir()
	git(t, repo, "init", "-q", "-b", "main")
	write(t, filepath.Join(repo, "a.txt"), "one\n")
	git(t, repo, "add", "a.txt")
	git(t, repo, "commit", "-q", "-m", "first")
	write(t, filepath.Join(repo, "a.txt"), "two\n")
	return repo
}

func TestAdvisorAskWithoutContextIsUnchanged(t *testing.T) {
	var f advisorFixture
	f.stubUpload(t, nil)
	args := map[string]any{"question": "q", "client_message_id": "c", "transfer_ids": []any{"t1"}}
	out, err := toolAdvisorAsk(context.Background(), f.client(headlessUUID, "/", `{"advisor_session_id":"a"}`), nil, "advisor_ask", args)
	if err != nil || out["advisor_session_id"] != "a" || out["context_errors"] != nil {
		t.Fatal(out, err)
	}
	if len(f.requests) != 1 || !reflect.DeepEqual(f.requests[0].body, args) || len(f.uploads) != 0 {
		t.Fatalf("plain ask changed: %+v uploads=%d", f.requests, len(f.uploads))
	}
}

func TestAdvisorAskAttachesTranscriptAndGitBundles(t *testing.T) {
	repo := advisorStores(t)
	for _, follow := range []bool{false, true} {
		var f advisorFixture
		f.stubUpload(t, nil)
		args := map[string]any{"question": "q", "client_message_id": "c", "transfer_ids": []any{"t1"}, "context": []any{"transcript", "git", "git"}}
		if follow {
			args["advisor_session_id"] = "adv"
		}
		out, err := callMCPTool(context.Background(), f.client(headlessUUID, repo, `{"advisor_session_id":"a"}`), nil, "advisor_ask", args)
		if err != nil || out["advisor_session_id"] != "a" || out["context_errors"] != nil {
			t.Fatal(out, err)
		}
		ask := f.ask(t)
		if _, present := ask.body["context"]; present {
			t.Fatal("context reached the server")
		}
		if !reflect.DeepEqual(ask.body["context_transfers"], map[string]any{"transcript": "transfer-transcript", "git": "transfer-git"}) ||
			!reflect.DeepEqual(ask.body["transfer_ids"], []any{"t1"}) || follow && ask.body["advisor_session_id"] != "adv" {
			t.Fatalf("ask body = %v", ask.body)
		}
		if _, present := args["context_transfers"]; present || args["context"] == nil {
			t.Fatal("the caller's arguments were mutated")
		}
		transcript, gitBundle := f.uploads["transcript"], f.uploads["git"]
		for _, want := range []string{"engine: claude\n", "native_session_id: " + headlessUUID + "\n", "cwd: /work/two\n", "[user]\nFix the build\n", "[tool call Bash]\n"} {
			if !strings.Contains(transcript, want) {
				t.Fatalf("transcript bundle lacks %q:\n%s", want, transcript)
			}
		}
		for _, want := range []string{"directory: " + repo + " (fleet workspace of this session)\n", "branch: main\n", "-one\n+two\n"} {
			if !strings.Contains(gitBundle, want) {
				t.Fatalf("git bundle lacks %q:\n%s", want, gitBundle)
			}
		}
		if !reflect.DeepEqual(f.engines, []string{"claude", "claude"}) {
			t.Fatal(f.engines)
		}
		for _, path := range f.paths {
			if _, err := os.Stat(filepath.Dir(path)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("bundle directory %s was left behind", filepath.Dir(path))
			}
		}
	}
}

func TestAdvisorAskSendsDespiteFailedBundles(t *testing.T) {
	advisorStores(t)
	var f advisorFixture
	f.stubUpload(t, nil)
	notRepo := t.TempDir()
	// The server answered null: the errors still reach the model.
	out, err := toolAdvisorAsk(context.Background(), f.client("44444444-4444-4444-8444-444444444444", notRepo, `null`), nil, "advisor_ask", map[string]any{"question": "q", "client_message_id": "c", "context": []any{"transcript", "git"}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(out["context_errors"], map[string]string{"transcript": "no transcript found", "git": "not a git repository"}) {
		t.Fatalf("context_errors = %#v", out["context_errors"])
	}
	ask := f.ask(t)
	if _, present := ask.body["context_transfers"]; present || ask.body["question"] != "q" || len(f.uploads) != 0 {
		t.Fatalf("ask body = %v uploads=%d", ask.body, len(f.uploads))
	}

	var g advisorFixture
	g.stubUpload(t, errors.New("pool full\nsecond line"))
	out, err = toolAdvisorAsk(context.Background(), g.client(headlessUUID, notRepo, `{"status":"queued"}`), nil, "advisor_ask", map[string]any{"question": "q", "client_message_id": "c", "context": []any{"transcript"}})
	if err != nil || out["status"] != "queued" || !reflect.DeepEqual(out["context_errors"], map[string]string{"transcript": "upload failed: pool full"}) {
		t.Fatal(out, err)
	}
	if _, present := g.ask(t).body["context_transfers"]; present {
		t.Fatal("a failed upload was named to the server")
	}
}

func TestAdvisorAskRejectsInvalidContext(t *testing.T) {
	for _, value := range []any{[]any{"everything"}, "git", []any{1}} {
		var f advisorFixture
		f.stubUpload(t, nil)
		if _, err := toolAdvisorAsk(context.Background(), f.client(headlessUUID, "/", `{}`), nil, "advisor_ask", map[string]any{"question": "q", "client_message_id": "c", "context": value}); err == nil || len(f.requests) != 0 {
			t.Fatalf("context %v: err=%v requests=%d", value, err, len(f.requests))
		}
	}
	// advisor_status and advisor_close are passed through untouched.
	var f advisorFixture
	f.stubUpload(t, nil)
	args := map[string]any{"advisor_session_id": "a", "context": []any{"git"}}
	if _, err := toolAdvisorAsk(context.Background(), f.client(headlessUUID, "/", `{}`), nil, "advisor_status", args); err != nil || len(f.requests) != 1 || !reflect.DeepEqual(f.requests[0].body, args) {
		t.Fatal(err, f.requests)
	}
}

// Without a signed host config the real uploader refuses cleanly, so the ask
// still goes out with the reason in context_errors.
func TestAdvisorContextUploadNeedsTheSignedConfig(t *testing.T) {
	headlessStores(t)
	path := filepath.Join(t.TempDir(), "advisor-git-x.txt")
	write(t, path, "bundle")
	if _, err := advisorContextUpload(context.Background(), config.EngineClaude, path); err == nil {
		t.Fatal("upload without a host config succeeded")
	}
	if _, err := advisorContextUpload(context.Background(), "", path); err == nil || err.Error() != "engine unknown" {
		t.Fatal(err)
	}
}

func TestAdvisorAskGeneratesTheClientMessageID(t *testing.T) {
	var f advisorFixture
	f.stubUpload(t, nil)
	if _, err := toolAdvisorAsk(context.Background(), f.client(headlessUUID, "/", `{}`), nil, "advisor_ask", map[string]any{"question": "q"}); err != nil {
		t.Fatal(err)
	}
	id, _ := f.ask(t).body["client_message_id"].(string)
	if !publicationUUIDPattern.MatchString(id) {
		t.Fatalf("generated client_message_id = %q", id)
	}
	// A caller's own id is kept.
	var g advisorFixture
	g.stubUpload(t, nil)
	if _, err := toolAdvisorAsk(context.Background(), g.client(headlessUUID, "/", `{}`), nil, "advisor_ask", map[string]any{"question": "q", "client_message_id": "c"}); err != nil || g.ask(t).body["client_message_id"] != "c" {
		t.Fatal(err, g.requests)
	}
}

func TestAdvisorAskRefusesTooManyTransfersBeforeUploading(t *testing.T) {
	advisorStores(t)
	var f advisorFixture
	f.stubUpload(t, nil)
	ids := make([]any, 9)
	for i := range ids {
		ids[i] = "t"
	}
	_, err := toolAdvisorAsk(context.Background(), f.client(headlessUUID, "/", `{}`), nil, "advisor_ask", map[string]any{"question": "q", "transfer_ids": ids, "context": []any{"transcript", "git"}})
	if err == nil || !strings.Contains(err.Error(), "at most 10 transfers") || len(f.uploads) != 0 || len(f.requests) != 0 {
		t.Fatalf("err=%v uploads=%d requests=%d", err, len(f.uploads), len(f.requests))
	}
}

func TestAdvisorAskNamesUnattachedBundlesInItsError(t *testing.T) {
	advisorStores(t)
	var f advisorFixture
	f.stubUpload(t, nil)
	client := f.client("44444444-4444-4444-8444-444444444444", t.TempDir(), `{}`)
	base := client.http.Transport
	client.http.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if strings.HasSuffix(req.URL.Path, "/advisor/ask") {
			return &http.Response{StatusCode: 409, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":{"code":"advisor_busy","message":"All advisor slots are taken; retry shortly"}}`))}, nil
		}
		return base.RoundTrip(req)
	})
	_, err := toolAdvisorAsk(context.Background(), client, nil, "advisor_ask", map[string]any{"question": "q", "context": []any{"transcript", "git"}})
	if err == nil || !strings.Contains(err.Error(), "context bundles not attached: git: not a git repository; transcript: no transcript found") {
		t.Fatalf("err = %v", err)
	}
}
