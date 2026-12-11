package agentbus

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestNativeSessionNamesUseBoundMetadataAcrossEngines(t *testing.T) {
	home := t.TempDir()
	for _, env := range []string{"CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "KIMI_CODE_HOME"} {
		t.Setenv(env, "")
	}
	t.Setenv("KIMI_CODE_HOME", filepath.Join(home, ".kimi-code"))
	write := func(path, text string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(home, ".codex/session_index.jsonl"), "{\"id\":\"native\",\"thread_name\":\"Old\"}\n{\"id\":\"other\",\"thread_name\":\"Wrong\"}\n{\"id\":\"native\",\"thread_name\":\"Release review\"}\n")
	write(filepath.Join(home, ".claude/projects/project/native.jsonl"), "{\"type\":\"custom-title\",\"sessionId\":\"native\",\"customTitle\":\"Schema review\"}\n{\"type\":\"custom-title\",\"sessionId\":\"other\",\"customTitle\":\"Wrong\"}\n")
	write(filepath.Join(home, ".grok/sessions/project/native/summary.json"), `{"info":{"id":"native"},"generated_title":"Policy review","session_summary":"Full transcript must never become a name"}`)
	write(filepath.Join(home, ".kimi-code/sessions/project", testKimiID, "state.json"), `{"id":"`+testKimiID+`","title":"Kimi review"}`)
	for engine, want := range map[string]string{"codex": "Release review", "claude": "Schema review", "grok": "Policy review", "kimi": "Kimi review"} {
		id := "native"
		if engine == "kimi" {
			id = testKimiID
		}
		if got := nativeSessionName(home, engine, id); got != want {
			t.Fatalf("%s name = %q, want %q", engine, got, want)
		}
		if got := nativeSessionName(home, engine, "../native"); got != "" {
			t.Fatalf("unsafe identity accepted: %q", got)
		}
		if got := nativeSessionName(home, engine, "missing"); got != "" {
			t.Fatalf("missing identity guessed: %q", got)
		}
	}
}

func TestSessionNameReportRetriesOriginalEventAndAllowsRenameBack(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	write := func(name string) {
		raw, _ := json.Marshal(map[string]string{"id": "native", "thread_name": name})
		if err := os.WriteFile(filepath.Join(home, "session_index.jsonl"), append(raw, '\n'), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var bodies []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		bodies = append(bodies, body)
		if len(bodies) == 1 {
			w.WriteHeader(503)
		} else {
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer server.Close()
	client := &sessionClient{id: "wrapper", http: &http.Client{Transport: rewriteTransport{server}}}
	r := &sessionNameReporter{}
	write("First")
	r.report(context.Background(), client, "codex", "native")
	write("Second")
	r.report(context.Background(), client, "codex", "native")
	if bodies[0]["client_event_id"] != bodies[1]["client_event_id"] || bodies[1]["payload"].(map[string]any)["name"] != "First" {
		t.Fatal("ambiguous name retry changed its ID or payload")
	}
	r.report(context.Background(), client, "codex", "native")
	r.report(context.Background(), client, "codex", "native")
	if len(bodies) != 3 {
		t.Fatal("unchanged name emitted another event")
	}
	write("First")
	r.report(context.Background(), client, "codex", "native")
	if len(bodies) != 4 || bodies[3]["client_event_id"] == bodies[0]["client_event_id"] {
		t.Fatal("rename back reused an older event")
	}
}

type recordingTitleWriter struct{ names []string }

func (w *recordingTitleWriter) setSessionName(_ string, name string) error {
	w.names = append(w.names, name)
	return nil
}

func TestUnchangedTitleDoesNotReReadIdentityEveryBeat(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	raw, _ := json.Marshal(map[string]string{"id": "native", "thread_name": "(Sinja) Plan"})
	if err := os.WriteFile(filepath.Join(home, "session_index.jsonl"), append(raw, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	selfCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if filepath.Base(req.URL.Path) == "self" {
			selfCalls++
			_, _ = w.Write([]byte(`{"name":"Sinja","session_id":"wrapper","native_session_id":"native","engine":"codex"}`))
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer server.Close()
	client := &sessionClient{id: "wrapper", http: &http.Client{Transport: rewriteTransport{server}}}
	writer := &recordingTitleWriter{}
	r := &sessionNameReporter{}
	for i := 0; i < 5; i++ {
		r.report(context.Background(), client, "codex", "native", writer)
	}
	if selfCalls != 1 || len(writer.names) != 0 {
		t.Fatalf("self calls = %d, renames = %v", selfCalls, writer.names)
	}
	// A native rename is a change: identity is confirmed again.
	raw, _ = json.Marshal(map[string]string{"id": "native", "thread_name": "Other"})
	if err := os.WriteFile(filepath.Join(home, "session_index.jsonl"), append(raw, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	r.report(context.Background(), client, "codex", "native", writer)
	if selfCalls != 2 {
		t.Fatalf("self calls after rename = %d", selfCalls)
	}
}
