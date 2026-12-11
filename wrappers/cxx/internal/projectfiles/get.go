package projectfiles

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// maxReply bounds the read answer: 4 MiB decoded is at most ~5.4 MiB of Base64,
// plus JSON string escaping of a text body (worst case 6x for control bytes).
const maxReply = 32 << 20

// GetResult deliberately excludes the content: the bytes go to disk only.
type GetResult struct {
	Project string `json:"project"`
	Name    string `json:"stored_name"`
	Output  string `json:"output"`
	Size    int64  `json:"size_bytes"`
	SHA256  string `json:"content_sha256"`
}

// get downloads one project file through the read-only project_file_read tool
// (a whole-body read: a windowed read slices a text body by bytes and can cut a
// multi-byte character), verifies size and SHA-256 against the server's own
// metadata and only then publishes it atomically at o.output.
func get(ctx context.Context, httpClient *http.Client, base, key string, o options) (GetResult, error) {
	var out GetResult
	target, err := filepath.Abs(o.output)
	if err != nil {
		return out, err
	}
	if !o.overwrite {
		if _, e := os.Lstat(target); e == nil {
			return out, fmt.Errorf("target exists; use --overwrite")
		} else if !errors.Is(e, os.ErrNotExist) {
			return out, e
		}
	}
	body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": "project-file-get", "method": "tools/call", "params": map[string]any{"name": "project_file_read", "arguments": map[string]any{"slug": o.slug, "stored_name": o.name}}})
	if err != nil {
		return out, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(base, "/")+"/mcp", bytes.NewReader(body))
	if err != nil {
		return out, err
	}
	req.Header.Set("X-API-Key", key)
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("X-Engine", o.engine)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	communicator.SetAPIHeader(req.Header)
	resp, err := httpClient.Do(req)
	if err != nil {
		return out, fmt.Errorf("project download failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, fmt.Errorf("project download HTTP %d", resp.StatusCode)
	}
	var reply struct {
		ID    string `json:"id"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	lr := &io.LimitedReader{R: resp.Body, N: maxReply + 1}
	if err = json.NewDecoder(lr).Decode(&reply); err != nil {
		if lr.N <= 0 {
			return out, fmt.Errorf("project download answer exceeds %d MiB", maxReply>>20)
		}
		return out, fmt.Errorf("project download answer incomplete: %w", err)
	}
	if reply.ID != "project-file-get" {
		return out, fmt.Errorf("project download answer ID mismatch")
	}
	if reply.Error != nil {
		return out, fmt.Errorf("project download rejected: %s", reply.Error.Message)
	}
	if reply.Result.IsError {
		msg := "project download rejected"
		for _, c := range reply.Result.Content {
			if c.Type == "text" && c.Text != "" {
				msg += ": " + c.Text
				break
			}
		}
		return out, fmt.Errorf("%s", msg)
	}
	var read struct {
		Project string `json:"project"`
		File    struct {
			Name      string  `json:"stored_name"`
			Content   *string `json:"content"`
			Encoding  string  `json:"content_encoding"`
			SHA256    string  `json:"content_sha256"`
			Size      int64   `json:"size_bytes"`
			Truncated bool    `json:"truncated"`
		} `json:"file"`
	}
	found := false
	for _, c := range reply.Result.Content {
		if c.Type == "text" && json.Unmarshal([]byte(c.Text), &read) == nil && read.File.Content != nil {
			found = true
			break
		}
	}
	if !found {
		return out, fmt.Errorf("project download answer carries no file content")
	}
	if read.Project != o.slug || read.File.Name != o.name {
		return out, fmt.Errorf("project download answer does not match the requested project or stored name")
	}
	if read.File.Truncated {
		return out, fmt.Errorf("project download answer is truncated")
	}
	var raw []byte
	switch read.File.Encoding {
	case "base64":
		raw, err = base64.StdEncoding.DecodeString(*read.File.Content)
		if err != nil {
			return out, fmt.Errorf("project download content is not valid Base64: %w", err)
		}
	case "", "utf8":
		raw = []byte(*read.File.Content)
	default:
		return out, fmt.Errorf("project download content encoding %q is not supported", read.File.Encoding)
	}
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	if read.File.SHA256 == "" || !strings.EqualFold(digest, read.File.SHA256) {
		return out, fmt.Errorf("project download SHA-256 mismatch: downloaded %s, server states %q; nothing written", digest, read.File.SHA256)
	}
	if read.File.Size != int64(len(raw)) {
		return out, fmt.Errorf("project download size mismatch: downloaded %d bytes, server states %d; nothing written", len(raw), read.File.Size)
	}
	if err = publish(target, raw, o.overwrite); err != nil {
		return out, err
	}
	out = GetResult{Project: read.Project, Name: read.File.Name, Output: target, Size: int64(len(raw)), SHA256: digest}
	return out, nil
}

// publish writes raw to a temporary file beside target, syncs it and moves it
// into place. Without overwrite the final step is a hard link, which fails when
// the target appeared meanwhile instead of replacing it.
func publish(target string, raw []byte, overwrite bool) error {
	tmp, err := os.CreateTemp(filepath.Dir(target), ".cxx-project-get-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if overwrite {
		return os.Rename(name, target)
	}
	if err = os.Link(name, target); err == nil {
		return nil
	} else if errors.Is(err, os.ErrExist) {
		return fmt.Errorf("target exists; use --overwrite")
	}
	// No hard links on this file system: fall back to a checked rename.
	if _, e := os.Lstat(target); e == nil {
		return fmt.Errorf("target exists; use --overwrite")
	}
	return os.Rename(name, target)
}

func runGet(ctx context.Context, client *http.Client, base, key string, o options, stdout, stderr io.Writer) int {
	result, err := get(ctx, client, base, key, o)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if o.json {
		err = json.NewEncoder(stdout).Encode(result)
	} else {
		_, err = fmt.Fprintf(stdout, "%s/%s -> %s  %d bytes  SHA-256 %s\n", result.Project, result.Name, result.Output, result.Size, result.SHA256)
	}
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}
