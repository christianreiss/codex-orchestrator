package agentbus

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/transfers"
)

// advisor_ask `context` bundles: built here, uploaded as short-lived fleet
// transfers, and named to the server as context_transfers. A bundle that
// cannot be built or uploaded never fails the ask; its reason is returned to
// the model as context_errors.
const advisorContextTTL = 7200

// advisorContextBudget bounds building and uploading every bundle, leaving
// the ask itself room inside the native client's tools/call timeout.
var advisorContextBudget = 15 * time.Second

// advisorContextUpload stores one bundle file as a fleet transfer and returns
// its id. The bundle's temporary directory, resume journal included, is removed
// afterwards either way: a failed bundle is reported, never resumed.
var advisorContextUpload = func(ctx context.Context, engine, path string) (string, error) {
	if engine == "" {
		return "", errors.New("engine unknown")
	}
	configPath, err := config.DefaultPathForEngine(engine)
	if err != nil {
		return "", err
	}
	pubkey, _ := signing.PublicKey()
	cfg, err := config.LoadForEngine(configPath, pubkey, false, engine)
	if err != nil {
		return "", errors.New("signed host config unavailable")
	}
	if cfg.EngineSuspended(engine) {
		return "", errors.New("engine is suspended")
	}
	client, err := transfers.NewClient(cfg, nil)
	if err != nil {
		return "", err
	}
	client.UploadJournalDir = filepath.Dir(path)
	transfer, err := client.Put(ctx, path, advisorContextTTL, false)
	if err != nil {
		return "", err
	}
	return transfer.ID, nil
}

// advisorContextKinds validates the `context` argument; nil means none.
func advisorContextKinds(raw any) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, errors.New(`context must be an array of "transcript" and/or "git"`)
	}
	seen := map[string]bool{}
	var kinds []string
	for _, item := range list {
		kind, _ := item.(string)
		if kind != "transcript" && kind != "git" {
			return nil, errors.New(`context must be an array of "transcript" and/or "git"`)
		}
		if !seen[kind] {
			seen[kind] = true
			kinds = append(kinds, kind)
		}
	}
	return kinds, nil
}

// advisorSession is what the bundles need to know about the calling session.
type advisorSession struct {
	engine, nativeID string
	selfErr          error
	transcript       transcriptExcerpt
	transcriptErr    error
	transcriptLoaded bool
}

func (s *advisorSession) loadTranscript() {
	if s.transcriptLoaded {
		return
	}
	s.transcriptLoaded = true
	switch {
	case s.selfErr != nil:
		s.transcriptErr = errors.New("session identity unavailable")
	case s.nativeID == "":
		s.transcriptErr = errors.New("native session unknown")
	default:
		s.transcript, s.transcriptErr = loadTranscript(s.engine, s.nativeID)
	}
}

// workingDirectory picks the session's working directory for the git
// bundle: the workspace the session checked in or moved to (agent_context),
// else the transcript's newest cwd, else this MCP server's own directory.
func (s *advisorSession) workingDirectory(ctx context.Context, client *sessionClient) (string, string) {
	var out struct {
		Workspace struct {
			Cwd string `json:"cwd"`
		} `json:"workspace"`
	}
	if client.post(ctx, "context/get", map[string]any{}, &out) == nil && isDirectory(out.Workspace.Cwd) {
		return out.Workspace.Cwd, "fleet workspace of this session"
	}
	s.loadTranscript()
	if isDirectory(s.transcript.cwd) {
		return s.transcript.cwd, "native session transcript"
	}
	cwd, _ := os.Getwd()
	return cwd, "cxx-agent process directory"
}

func isDirectory(path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// attachAdvisorContext builds and uploads the requested bundles. It returns
// the transfer id of each bundle that made it and a short reason for each
// one that did not.
func attachAdvisorContext(ctx context.Context, client *sessionClient, kinds []string) (map[string]string, map[string]string) {
	ids, failures := map[string]string{}, map[string]string{}
	if len(kinds) == 0 {
		return ids, failures
	}
	ctx, cancel := context.WithTimeout(ctx, advisorContextBudget)
	defer cancel()
	now := time.Now()
	session := &advisorSession{engine: strings.TrimSpace(os.Getenv("CXX_AGENT_PORTAL_ENGINE"))}
	var self ownIdentity
	if session.selfErr = client.post(ctx, "self", map[string]any{}, &self); session.selfErr == nil {
		if self.Engine != "" {
			session.engine = self.Engine
		}
		session.nativeID = self.NativeID
	}
	// Both bundles may read the transcript; read it once, before they run.
	wantGit := false
	for _, kind := range kinds {
		wantGit = wantGit || kind == "git"
		if kind == "transcript" {
			session.loadTranscript()
		}
	}
	dir, gitSource := "", ""
	if wantGit {
		dir, gitSource = session.workingDirectory(ctx, client)
	}
	tmp, err := os.MkdirTemp("", "cxx-advisor-context-")
	if err != nil {
		for _, kind := range kinds {
			failures[kind] = "temporary directory unavailable"
		}
		return ids, failures
	}
	defer os.RemoveAll(tmp)
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, kind := range kinds {
		wg.Add(1)
		go func(kind string) {
			defer wg.Done()
			id, err := buildAndUploadBundle(ctx, session, kind, dir, gitSource, tmp, now)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failures[kind] = bundleFailure(ctx, err)
				return
			}
			ids[kind] = id
		}(kind)
	}
	wg.Wait()
	return ids, failures
}

func buildAndUploadBundle(ctx context.Context, session *advisorSession, kind, dir, gitSource, tmp string, now time.Time) (string, error) {
	var data []byte
	var err error
	switch kind {
	case "transcript":
		if session.transcriptErr != nil {
			return "", session.transcriptErr
		}
		cwd := session.transcript.cwd
		if cwd == "" {
			cwd = "(not recorded)"
		}
		data = renderTranscriptBundle(session.engine, session.nativeID, cwd, session.transcript, now)
	case "git":
		if data, err = buildGitBundle(ctx, dir, gitSource, now); err != nil {
			return "", err
		}
	}
	path := filepath.Join(tmp, "advisor-"+kind+"-"+now.UTC().Format("20060102T150405Z")+".txt")
	if err = os.WriteFile(path, data, 0o600); err != nil {
		return "", errors.New("bundle could not be written")
	}
	id, err := advisorContextUpload(ctx, session.engine, path)
	if err != nil {
		return "", &bundleUploadError{err}
	}
	return id, nil
}

type bundleUploadError struct{ err error }

func (e *bundleUploadError) Error() string { return "upload failed: " + shortError(e.err) }

func bundleFailure(ctx context.Context, err error) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return "timed out"
	}
	return shortError(err)
}

// withAdvisorContext replaces `context` by context_transfers in a copy of
// the advisor_ask arguments. Only bundles that were uploaded are named; the
// key is omitted when none was.
// advisorMaxTransfers mirrors the server's ADVISOR_MAX_TRANSFERS.
const advisorMaxTransfers = 10

// advisorContextErrorText renders context_errors for an error message, in a stable order.
func advisorContextErrorText(failures map[string]string) string {
	kinds := make([]string, 0, len(failures))
	for kind := range failures {
		kinds = append(kinds, kind)
	}
	sort.Strings(kinds)
	parts := make([]string, 0, len(kinds))
	for _, kind := range kinds {
		parts = append(parts, kind+": "+failures[kind])
	}
	return strings.Join(parts, "; ")
}

func withAdvisorContext(ctx context.Context, client *sessionClient, args map[string]any) (map[string]any, map[string]string, error) {
	raw, present := args["context"]
	if !present {
		return args, nil, nil
	}
	kinds, err := advisorContextKinds(raw)
	if err != nil {
		return nil, nil, err
	}
	// The server caps transfers per ask, bundles included; refuse before uploading
	// anything that it would reject and leave behind.
	if ids, _ := args["transfer_ids"].([]any); len(ids)+len(kinds) > advisorMaxTransfers {
		return nil, nil, fmt.Errorf("at most %d transfers per ask, context bundles included: drop transfer_ids or context entries", advisorMaxTransfers)
	}
	body := make(map[string]any, len(args))
	for key, value := range args {
		if key != "context" {
			body[key] = value
		}
	}
	ids, failures := attachAdvisorContext(ctx, client, kinds)
	if len(ids) > 0 {
		transfers := map[string]any{}
		for kind, id := range ids {
			transfers[kind] = id
		}
		body["context_transfers"] = transfers
	}
	return body, failures, nil
}
