package projectfiles

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPutUploadsExactBinaryAndVerifiesReceiptAcrossEngines(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			raw := bytes.Repeat([]byte{0, 255, 9, 3}, 20<<10)
			sum := sha256.Sum256(raw)
			digest := hex.EncodeToString(sum[:])
			path := filepath.Join(t.TempDir(), "artifact.bin")
			if err := os.WriteFile(path, raw, 0600); err != nil {
				t.Fatal(err)
			}
			calls := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if r.URL.Path != "/mcp" || r.Header.Get("X-API-Key") != "test" || r.Header.Get("Authorization") != "Bearer test" || r.Header.Get("X-Engine") != engine {
					t.Errorf("request=%s headers=%v", r.URL.Path, r.Header)
				}
				var body struct {
					Params struct {
						Name      string            `json:"name"`
						Arguments map[string]string `json:"arguments"`
					} `json:"params"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				uploaded, err := base64.StdEncoding.DecodeString(body.Params.Arguments["content"])
				if err != nil || !bytes.Equal(uploaded, raw) || body.Params.Name != "project_file_upsert" {
					t.Fatal("file bytes changed")
				}
				metadata, _ := json.Marshal(map[string]any{"project": "demo", "file": map[string]any{"id": 12, "stored_name": "artifact.bin", "size_bytes": len(raw), "content_sha256": digest, "content": body.Params.Arguments["content"]}})
				json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": "project-file-put", "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": string(metadata)}}}})
			}))
			defer server.Close()
			got, err := put(context.Background(), server.Client(), server.URL, "test", options{slug: "demo", path: path, name: "artifact.bin", engine: engine})
			if err != nil {
				t.Fatal(err)
			}
			output, _ := json.Marshal(got)
			if strings.Contains(string(output), "content\"") || calls != 1 || got.File.SHA256 != digest {
				t.Fatalf("metadata=%s calls=%d", output, calls)
			}
		})
	}
}
func TestPutRefusesOversizedFileBeforeNetwork(t *testing.T) {
	path := filepath.Join(t.TempDir(), "large")
	if err := os.WriteFile(path, make([]byte, maxBytes+1), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := put(context.Background(), nil, "", "", options{path: path})
	if err == nil || !strings.Contains(err.Error(), "4 MiB") {
		t.Fatalf("error=%v", err)
	}
}
func TestPutRejectsIncorrectReceiptWithoutReplay(t *testing.T) {
	path := filepath.Join(t.TempDir(), "small")
	os.WriteFile(path, []byte("local bytes"), 0600)
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		io.WriteString(w, `{"id":"project-file-put","result":{"content":[{"type":"text","text":"{\"project\":\"demo\",\"file\":{\"stored_name\":\"small\",\"size_bytes\":11,\"content_sha256\":\"wrong\"}}"}]}}`)
	}))
	defer server.Close()
	_, err := put(context.Background(), server.Client(), server.URL, "test", options{slug: "demo", path: path, name: "small", engine: "codex"})
	if err == nil || calls != 1 {
		t.Fatalf("error=%v requests=%d", err, calls)
	}
}
func TestCommandEngineParityAndHelp(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		o, err := parse([]string{"file", "put", "demo", "/tmp/file", "--description", "text", "--stored-name", "report.bin", "--json"}, engine)
		if err != nil || o.engine != engine || o.name != "report.bin" {
			t.Fatalf("options=%+v err=%v", o, err)
		}
	}
	var out, errOut bytes.Buffer
	if code := Command([]string{"--help"}, "", &out, &errOut); code != 0 || !strings.Contains(out.String(), "project file put") {
		t.Fatalf("help=%s error=%s", out.String(), errOut.String())
	}
}

func readServer(t *testing.T, content, encoding, digest string, size int, calls *int) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*calls++
		var body struct {
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Params.Name != "project_file_read" || body.Params.Arguments["stored_name"] != "artifact.bin" || r.Header.Get("X-API-Key") != "test" {
			t.Errorf("bad request %+v err=%v", body, err)
		}
		meta, _ := json.Marshal(map[string]any{"project": "demo", "file": map[string]any{"stored_name": "artifact.bin", "content": content, "content_encoding": encoding, "content_sha256": digest, "size_bytes": size}})
		json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": "project-file-get", "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": string(meta)}}}})
	}))
}

func TestGetWritesVerifiedBytesAtomicallyAndRefusesOverwrite(t *testing.T) {
	raw := bytes.Repeat([]byte{0, 255, 9, 3}, 1000)
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	calls := 0
	server := readServer(t, base64.StdEncoding.EncodeToString(raw), "base64", digest, len(raw), &calls)
	defer server.Close()
	dir := t.TempDir()
	out := filepath.Join(dir, "got.bin")
	o := options{action: "get", slug: "demo", name: "artifact.bin", output: out, engine: "claude"}
	res, err := get(context.Background(), server.Client(), server.URL, "test", o)
	if err != nil || res.SHA256 != digest || res.Size != int64(len(raw)) {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if got, _ := os.ReadFile(out); !bytes.Equal(got, raw) {
		t.Fatal("bytes differ")
	}
	if _, err = get(context.Background(), server.Client(), server.URL, "test", o); err == nil || !strings.Contains(err.Error(), "--overwrite") || calls != 1 {
		t.Fatalf("expected refusal before network, err=%v calls=%d", err, calls)
	}
	o.overwrite = true
	if _, err = get(context.Background(), server.Client(), server.URL, "test", o); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("temp files left: %v", entries)
	}
}

func TestGetUTF8AndEmptyBase64(t *testing.T) {
	text := "grüße\n"
	sum := sha256.Sum256([]byte(text))
	calls := 0
	server := readServer(t, text, "utf8", hex.EncodeToString(sum[:]), len(text), &calls)
	defer server.Close()
	out := filepath.Join(t.TempDir(), "t.txt")
	if _, err := get(context.Background(), server.Client(), server.URL, "test", options{slug: "demo", name: "artifact.bin", output: out}); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(out); string(got) != text {
		t.Fatalf("got %q", got)
	}
	empty := sha256.Sum256(nil)
	server2 := readServer(t, "", "base64", hex.EncodeToString(empty[:]), 0, &calls)
	defer server2.Close()
	out2 := filepath.Join(t.TempDir(), "e")
	if _, err := get(context.Background(), server2.Client(), server2.URL, "test", options{slug: "demo", name: "artifact.bin", output: out2}); err != nil {
		t.Fatal(err)
	}
	if st, err := os.Stat(out2); err != nil || st.Size() != 0 {
		t.Fatalf("stat=%v err=%v", st, err)
	}
}

func TestGetDigestMismatchWritesNothing(t *testing.T) {
	calls := 0
	server := readServer(t, base64.StdEncoding.EncodeToString([]byte("abc")), "base64", strings.Repeat("0", 64), 3, &calls)
	defer server.Close()
	dir := t.TempDir()
	out := filepath.Join(dir, "x")
	_, err := get(context.Background(), server.Client(), server.URL, "test", options{slug: "demo", name: "artifact.bin", output: out})
	if err == nil || !strings.Contains(err.Error(), "SHA-256 mismatch") {
		t.Fatalf("err=%v", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("files left: %v", entries)
	}
}

func TestGetParse(t *testing.T) {
	o, err := parse([]string{"file", "get", "demo", "a.bin", "--output", "/tmp/x", "--overwrite", "--json"}, "kimi")
	if err != nil || o.action != "get" || o.name != "a.bin" || o.output != "/tmp/x" || !o.overwrite || !o.json || o.engine != "kimi" {
		t.Fatalf("o=%+v err=%v", o, err)
	}
	for _, bad := range [][]string{
		{"file", "get", "demo", "a.bin"},
		{"file", "get", "demo", "a.bin", "--output", "x", "--description", "d"},
		{"file", "put", "demo", "f", "--output", "x"},
		{"file", "put", "demo", "f", "--overwrite"},
	} {
		if _, err := parse(bad, "codex"); err == nil {
			t.Fatalf("expected error for %v", bad)
		}
	}
}
