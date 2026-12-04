package transfers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func fixture(t *testing.T) (*Client, *[]byte) {
	t.Helper()
	t.Setenv("XDG_STATE_HOME", filepath.Join(t.TempDir(), "state"))
	var m upload
	data := []byte{}
	sealed := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") != "test" {
			w.WriteHeader(401)
			return
		}
		switch {
		case r.Method == "POST" && r.URL.Path == "/host/transfers":
			var next upload
			_ = json.NewDecoder(r.Body).Decode(&next)
			if m.ID != "" && m != next {
				w.WriteHeader(409)
				return
			}
			m = next
		case r.Method == "PUT":
			if r.URL.Query().Get("offset") != fmt.Sprint(len(data)) {
				w.WriteHeader(409)
				return
			}
			b, _ := io.ReadAll(r.Body)
			data = append(data, b...)
		case strings.HasSuffix(r.URL.Path, "/complete"):
			sealed = true
		case strings.HasSuffix(r.URL.Path, "/content"):
			offset := 0
			if r.Header.Get("Range") != "" {
				_, _ = fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-", &offset)
			}
			w.Header().Set("Content-Length", fmt.Sprint(len(data)-offset))
			w.Header().Set("ETag", "\""+m.SHA256+"\"")
			if offset > 0 {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", offset, len(data)-1, len(data)))
				w.WriteHeader(206)
			}
			_, _ = w.Write(data[offset:])
			return
		}
		status := "uploading"
		hash := ""
		if sealed {
			status = "live"
			hash = m.SHA256
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": response{Transfer: Transfer{ID: m.ID, Name: m.Name, Size: int64(len(data)), Status: status, SHA256: hash}, ChunkBytes: 4}})
	}))
	t.Cleanup(server.Close)
	return &Client{HTTP: server.Client(), BaseURL: server.URL, APIKey: "test", Engine: "codex"}, &data
}
func source(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "source.bin")
	if err := os.WriteFile(path, []byte{0, 255, 10, 128, 0, 5, 6, 7, 8, 9, 10}, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}
func TestLostUploadAckAndDownloadResume(t *testing.T) {
	c, data := fixture(t)
	path := source(t)
	ctx := context.Background()
	real := c.HTTP.Transport
	if real == nil {
		real = http.DefaultTransport
	}
	lost := false
	c.HTTP.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		resp, err := real.RoundTrip(r)
		if err == nil && r.Method == "PUT" && !lost {
			lost = true
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			return nil, fmt.Errorf("lost ACK")
		}
		return resp, err
	})
	if _, err := c.Put(ctx, path, 600, false); err == nil {
		t.Fatal("missing lost response error")
	}
	if len(*data) != 4 {
		t.Fatalf("committed offset %d", len(*data))
	}
	c.HTTP.Transport = real
	tr, err := c.Put(ctx, path, 600, true)
	if err != nil {
		t.Fatal(err)
	}
	original, _ := os.ReadFile(path)
	if !bytes.Equal(*data, original) {
		t.Fatal("resumed upload duplicated bytes")
	}
	output := filepath.Join(t.TempDir(), "download.bin")
	interrupted := false
	c.HTTP.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		resp, err := real.RoundTrip(r)
		if err == nil && strings.HasSuffix(r.URL.Path, "/content") && !interrupted {
			interrupted = true
			resp.Body = struct {
				io.Reader
				io.Closer
			}{io.LimitReader(resp.Body, 3), resp.Body}
		}
		return resp, err
	})
	if _, err = c.Get(ctx, tr.ID, output, false, false); err == nil {
		t.Fatal("accepted truncated download")
	}
	if _, err = os.Stat(output); !os.IsNotExist(err) {
		t.Fatal("partial file published")
	}
	c.HTTP.Transport = real
	if _, err = c.Get(ctx, tr.ID, output, true, false); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(output)
	if !bytes.Equal(got, original) {
		t.Fatal("wrong resumed bytes")
	}
	if _, err = c.Get(ctx, tr.ID, output, false, false); err == nil {
		t.Fatal("overwrote existing target")
	}
}
func TestSourceChangesAndCorruptDownload(t *testing.T) {
	c, _ := fixture(t)
	path := source(t)
	real := c.HTTP.Transport
	c.HTTP.Transport = transportFunc(func(*http.Request) (*http.Response, error) { return nil, fmt.Errorf("offline") })
	_, _ = c.Put(context.Background(), path, 600, false)
	_ = os.WriteFile(path, []byte("changed"), 0600)
	if _, err := c.Put(context.Background(), path, 600, true); err == nil || !strings.Contains(err.Error(), "changed") {
		t.Fatalf("source change: %v", err)
	}
	c.HTTP.Transport = real
	path = source(t)
	tr, err := c.Put(context.Background(), path, 600, false)
	if err != nil {
		t.Fatal(err)
	}
	base := real
	if base == nil {
		base = http.DefaultTransport
	}
	c.HTTP.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		resp, err := base.RoundTrip(r)
		if err == nil && strings.HasSuffix(r.URL.Path, "/content") {
			resp.Body.Close()
			resp.Body = io.NopCloser(bytes.NewReader(bytes.Repeat([]byte{42}, int(tr.Size))))
		}
		return resp, err
	})
	output := filepath.Join(t.TempDir(), "out")
	if _, err = c.Get(context.Background(), tr.ID, output, false, false); err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("corrupt download: %v", err)
	}
	if _, err = os.Stat(output); !os.IsNotExist(err) {
		t.Fatal("published corrupt file")
	}
}

func TestDownloadUnknownLengthStillVerifiesBytes(t *testing.T) {
	for _, mode := range []string{"complete", "short", "long", "corrupt", "known-mismatch"} {
		t.Run(mode, func(t *testing.T) {
			c, _ := fixture(t)
			path := source(t)
			original, _ := os.ReadFile(path)
			tr, err := c.Put(context.Background(), path, 600, false)
			if err != nil {
				t.Fatal(err)
			}
			transportMode := mode
			base := http.DefaultTransport
			c.HTTP.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
				resp, err := base.RoundTrip(r)
				if err == nil && strings.HasSuffix(r.URL.Path, "/content") {
					resp.Body.Close()
					offset := 0
					if r.Header.Get("Range") != "" {
						_, _ = fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-", &offset)
					}
					body := append([]byte(nil), original[offset:]...)
					switch transportMode {
					case "short":
						body = body[:len(body)-1]
					case "long":
						body = append(body, 42)
					case "corrupt":
						body[0] ^= 0xff
					}
					resp.ContentLength = -1
					resp.Header.Del("Content-Length")
					if transportMode == "known-mismatch" {
						resp.ContentLength = int64(len(body) - 1)
					}
					resp.Body = io.NopCloser(bytes.NewReader(body))
				}
				return resp, err
			})
			output := filepath.Join(t.TempDir(), "download")
			_, err = c.Get(context.Background(), tr.ID, output, false, false)
			if mode == "complete" {
				if err != nil {
					t.Fatalf("valid unknown-length body refused: %v", err)
				}
				got, readErr := os.ReadFile(output)
				if readErr != nil || !bytes.Equal(got, original) {
					t.Fatalf("download: %v %v", got, readErr)
				}
				return
			}
			want := map[string]string{"short": "incomplete", "long": "exceeds", "corrupt": "SHA-256", "known-mismatch": "expected 11 bytes, received Content-Length 10"}[mode]
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Fatalf("%s body: %v, want %s", mode, err, want)
			}
			if _, err := os.Stat(output); !os.IsNotExist(err) {
				t.Fatal("unverified bytes published")
			}
			if mode == "short" {
				transportMode = "complete"
				if _, err := c.Get(context.Background(), tr.ID, output, true, false); err != nil {
					t.Fatalf("resume unknown-length body: %v", err)
				}
				got, err := os.ReadFile(output)
				if err != nil || !bytes.Equal(got, original) {
					t.Fatalf("resumed bytes: %v %v", got, err)
				}
			}
		})
	}
}
func TestCommandOptions(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		o, err := parse([]string{"get", "id", "--output", "file", "--resume", "--json"}, engine)
		if err != nil || o.engine != engine || !o.resume || !o.json {
			t.Fatalf("%s: %+v %v", engine, o, err)
		}
	}
	put, err := parse([]string{"put", "file", "--journal-dir", "state dir", "--resume"}, "codex")
	if err != nil || put.journalDir != "state dir" || !put.resume {
		t.Fatalf("upload journal flags: %+v %v", put, err)
	}
	for _, args := range [][]string{
		{"put"}, {"get", "id"}, {"put", "file", "--ttl-seconds", "-1"},
		{"get", "id", "--output", "file", "--engine", "other"},
		{"get", "id", "--output", "file", "--journal-dir", "state"},
		{"put", "file", "--journal-dir"}, {"put", "file", "--journal-dir", ""},
	} {
		if _, err := parse(args, ""); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
}

// Runs only against the disposable Fastify/MySQL fixture started by Vitest.
func TestFleetHTTPAcceptance(t *testing.T) {
	address := os.Getenv("CXX_TRANSFER_TEST_URL")
	if address == "" {
		t.Skip("no disposable fleet server")
	}
	dir := t.TempDir()
	c := &Client{HTTP: &http.Client{}, BaseURL: address, APIKey: "sender", Engine: "codex"}
	ctx := context.Background()
	for _, size := range []int64{0, 80 << 20, 3 << 30} {
		path := filepath.Join(dir, fmt.Sprintf("source-%d", size))
		f, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if err = f.Truncate(size); err != nil {
			t.Fatal(err)
		}
		if size > 0 {
			_, _ = f.WriteAt([]byte{0, 255, 128, 10, 0, 42}, size-6)
		}
		f.Close()
		var baseline runtime.MemStats
		runtime.ReadMemStats(&baseline)
		var peak uint64 = baseline.HeapAlloc
		var lock sync.Mutex
		done := make(chan struct{})
		go func() {
			ticker := time.NewTicker(20 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-done:
					return
				case <-ticker.C:
					var m runtime.MemStats
					runtime.ReadMemStats(&m)
					lock.Lock()
					peak = max(peak, m.HeapAlloc)
					lock.Unlock()
				}
			}
		}()
		started := time.Now()
		tr, err := c.Put(ctx, path, 3600, false)
		if err != nil {
			close(done)
			t.Fatal(err)
		}
		receiver := *c
		receiver.APIKey = "receiver"
		output := path + ".download"
		if _, err = receiver.Get(ctx, tr.ID, output, false, false); err != nil {
			close(done)
			t.Fatal(err)
		}
		elapsed := time.Since(started)
		close(done)
		lock.Lock()
		growth := int64(peak) - int64(baseline.HeapAlloc)
		lock.Unlock()
		if growth > 128<<20 {
			t.Fatalf("client heap grew %d bytes", growth)
		}
		got, err := os.Open(output)
		if err != nil {
			t.Fatal(err)
		}
		h := sha256.New()
		_, _ = io.Copy(h, got)
		got.Close()
		if hex.EncodeToString(h.Sum(nil)) != tr.SHA256 {
			t.Fatal("download hash mismatch")
		}
		t.Logf("%d bytes round-trip in %s, %.1f MiB/s aggregate, client peak heap growth %.1f MiB", size, elapsed, float64(2*size)/(1<<20)/elapsed.Seconds(), float64(growth)/(1<<20))
		os.Remove(path)
		os.Remove(output)
	}
}

// A disconnected communicator answers a sent request with a synthetic 409
// (communicator.Transport). The server may already hold the transfer, so the
// failure must name the journaled ID and recovery, a plain retry must not
// allocate a second upload, and --resume must finish the same one.
func TestCommunicatorOutcomeUnknownNamesTransferAndResumes(t *testing.T) {
	c, data := fixture(t)
	path := source(t)
	real := c.HTTP.Transport
	if real == nil {
		real = http.DefaultTransport
	}
	posts := 0
	c.HTTP.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		create := r.Method == "POST" && r.URL.Path == "/host/transfers"
		if create {
			posts++
		}
		resp, err := real.RoundTrip(r)
		if err == nil && create && posts == 1 {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			return &http.Response{StatusCode: 409, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":{"code":"communicator_outcome_unknown","message":"Local communicator disconnected; request outcome unknown"}}`)), Request: r}, nil
		}
		return resp, err
	})
	journalPath := defaultJournalPath(t, path)
	_, err := c.Put(context.Background(), path, 7200, false)
	var put *PutError
	if !errors.As(err, &put) || !strings.Contains(err.Error(), "outcome unknown") {
		t.Fatalf("want PutError, got %v", err)
	}
	j, jerr := readJournal(journalPath)
	if jerr != nil || put.ID != j.Upload.ID || put.Journal != journalPath {
		t.Fatalf("error does not name the journaled transfer: %+v %v", put, jerr)
	}
	if !strings.Contains(put.Guidance(), put.ID) || !strings.HasSuffix(put.ResumeCommand(), " --resume --engine codex") {
		t.Fatalf("missing recovery guidance: %s", put.Guidance())
	}
	var stdout, stderr bytes.Buffer
	reportFailure(err, true, &stdout, &stderr)
	var out map[string]any
	if e := json.Unmarshal(stdout.Bytes(), &out); e != nil || out["id"] != put.ID || out["outcome"] != "unknown" || out["resume_command"] != put.ResumeCommand() {
		t.Fatalf("json recovery output %q: %v", stdout.String(), e)
	}
	if !strings.Contains(stderr.String(), "transfer_delete") {
		t.Fatalf("stderr lacks abandon step: %s", stderr.String())
	}
	if _, err = c.Put(context.Background(), path, 7200, false); err == nil || errors.As(err, &put) || posts != 1 {
		t.Fatalf("plain retry must be refused before any request: %v (posts %d)", err, posts)
	}
	tr, err := c.Put(context.Background(), path, 7200, true)
	if err != nil || tr.ID != j.Upload.ID || posts != 2 {
		t.Fatalf("resume: %v id %s posts %d", err, tr.ID, posts)
	}
	original, _ := os.ReadFile(path)
	if !bytes.Equal(*data, original) {
		t.Fatal("resumed upload differs")
	}
	if _, err = os.Stat(journalPath); !os.IsNotExist(err) {
		t.Fatal("journal kept after success")
	}
}

func TestShellQuote(t *testing.T) {
	for in, want := range map[string]string{"/tmp/a.tar": "/tmp/a.tar", "/tmp/a b": "'/tmp/a b'", "it's": `'it'\''s'`} {
		if got := shellQuote(in); got != want {
			t.Fatalf("shellQuote(%q) = %s, want %s", in, got, want)
		}
	}
}

func TestUploadFromReadOnlyDirectoryWithExternalJournal(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can write to a mode-0555 directory")
	}
	c, data := fixture(t)
	path := source(t)
	dir := filepath.Dir(path)
	if err := os.Chmod(dir, 0555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0755) })
	c.UploadJournalDir = filepath.Join(t.TempDir(), "upload state")
	if err := os.Mkdir(c.UploadJournalDir, 0700); err != nil {
		t.Fatal(err)
	}
	// Lose the first chunk acknowledgement after the server commits the bytes.
	real := c.HTTP.Transport
	if real == nil {
		real = http.DefaultTransport
	}
	lost := false
	c.HTTP.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		resp, err := real.RoundTrip(r)
		if err == nil && r.Method == "PUT" && !lost {
			lost = true
			resp.Body.Close()
			return nil, errors.New("lost chunk acknowledgement")
		}
		return resp, err
	})
	ctx := context.Background()
	_, err := c.Put(ctx, path, 3600, false)
	var put *PutError
	if !errors.As(err, &put) || filepath.Dir(put.Journal) != c.UploadJournalDir || len(*data) != 4 {
		t.Fatalf("upload did not create a resumable external journal: %v", err)
	}
	if !strings.HasSuffix(put.ResumeCommand(), " --journal-dir "+shellQuote(c.UploadJournalDir)) {
		t.Fatalf("resume command lost journal directory: %s", put.ResumeCommand())
	}
	info, err := os.Stat(put.Journal)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("invalid external journal: %v %v", info, err)
	}
	if _, err = c.Put(ctx, path, 3600, false); !errors.Is(err, os.ErrExist) {
		t.Fatalf("plain retry did not refuse an existing journal: %v", err)
	}
	tr, err := c.Put(ctx, path, 3600, true)
	if err != nil || tr.ID != put.ID {
		t.Fatalf("resume did not finish the original upload: %+v %v", tr, err)
	}
	original, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(*data, original) {
		t.Fatalf("uploaded bytes differ: %v", err)
	}
	if _, err = os.Stat(put.Journal); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("external journal kept after success: %v", err)
	}
}

func defaultJournalPath(t *testing.T, source string) string {
	t.Helper()
	dir, err := defaultJournalDir()
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(source))
	return filepath.Join(dir, hex.EncodeToString(sum[:])+uploadJournalSuffix)
}

func TestDefaultJournalDirFollowsXDGThenHome(t *testing.T) {
	t.Setenv("XDG_STATE_HOME", "/xdg/state")
	if dir, err := defaultJournalDir(); err != nil || dir != filepath.Join("/xdg/state", "cxx", "transfers") {
		t.Fatalf("xdg dir %q %v", dir, err)
	}
	home := t.TempDir()
	t.Setenv("XDG_STATE_HOME", "")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if dir, err := defaultJournalDir(); err != nil || dir != filepath.Join(home, ".local", "state", "cxx", "transfers") {
		t.Fatalf("home dir %q %v", dir, err)
	}
}

func TestDefaultUploadJournalStaysOutOfTheSourceDirectory(t *testing.T) {
	c, _ := fixture(t)
	path := source(t)
	real := c.HTTP.Transport
	if real == nil {
		real = http.DefaultTransport
	}
	c.HTTP.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method == "PUT" {
			return nil, errors.New("lost chunk acknowledgement")
		}
		return real.RoundTrip(r)
	})
	_, err := c.Put(context.Background(), path, 3600, false)
	var put *PutError
	if !errors.As(err, &put) || put.Journal != defaultJournalPath(t, path) {
		t.Fatalf("journal not in the state directory: %v", err)
	}
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("source directory gained files: %v", entries)
	}
	if info, e := os.Stat(filepath.Dir(put.Journal)); e != nil || info.Mode().Perm() != 0700 && runtime.GOOS != "windows" {
		t.Fatalf("state directory: %v %v", info, e)
	}
	if strings.Contains(put.ResumeCommand(), "--journal-dir") {
		t.Fatalf("default state directory needs no flag: %s", put.ResumeCommand())
	}
}

func TestUploadRefusesWhenStateDirectoryCannotBeCreated(t *testing.T) {
	c, _ := fixture(t)
	blocker := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(blocker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("XDG_STATE_HOME", blocker)
	path := source(t)
	_, err := c.Put(context.Background(), path, 3600, false)
	if err == nil || !strings.Contains(err.Error(), "--journal-dir") {
		t.Fatalf("want an error naming --journal-dir, got %v", err)
	}
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("fell back to the source directory: %v", entries)
	}
}

func TestLegacyAdjacentJournalStillResumesAndBlocksPlainPut(t *testing.T) {
	c, data := fixture(t)
	path := source(t)
	raw, _ := os.ReadFile(path)
	sum := sha256.Sum256(raw)
	id := "11111111-2222-4333-8444-555555555555"
	legacyPath := path + ".cxx-upload.json"
	err := writeJournal(legacyPath, journal{Version: 1, Server: c.BaseURL, Engine: c.Engine, Path: path,
		Upload: upload{ID: id, Name: "source.bin", Size: int64(len(raw)), SHA256: hex.EncodeToString(sum[:]), TTL: 3600}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = c.Put(context.Background(), path, 3600, false); !errors.Is(err, os.ErrExist) {
		t.Fatalf("plain put must be refused while a legacy sidecar exists: %v", err)
	}
	tr, err := c.Put(context.Background(), path, 3600, true)
	if err != nil || tr.ID != id || !bytes.Equal(*data, raw) {
		t.Fatalf("legacy resume: %v %+v", err, tr)
	}
	if _, err = os.Stat(legacyPath); !os.IsNotExist(err) {
		t.Fatal("legacy sidecar kept after success")
	}
}
