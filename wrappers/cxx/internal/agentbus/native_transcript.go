package agentbus

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/housekeeping"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
	"github.com/google/uuid"
)

var (
	errNativeTranscriptMissing = errors.New("native transcript missing; fresh start requires operator approval")
	// errNativeTranscriptUnproven: not found, but part of the store was not searched.
	errNativeTranscriptUnproven = errors.New("native transcript not found, and the session store has links that were not searched")
	// errNativeTranscriptSetAside: not in its place, but a housekeeping run
	// may still move it back. Never proof of absence.
	errNativeTranscriptSetAside = errors.New("native session is set aside by a housekeeping run; retry later")
)

// holdNativeResume takes the housekeeping fence of a Claude session about to
// be resumed, before its transcript is looked for. It waits while a run has the
// session set aside, so a session that run keeps is found, and the run keeps a
// session whose fence is held. Release it once the native process has ended.
// Codex, Grok and Kimi runs need an idle engine and reserve it on the server,
// so they set nothing aside beside a delivery.
func holdNativeResume(ctx context.Context, engine, id string) (func(), error) {
	if engine != config.EngineClaude || id == "" {
		return func() {}, nil
	}
	root, err := sessionguard.Root(engine)
	if err != nil {
		return func() {}, nil // checkNativeTranscript reports it
	}
	return housekeeping.HoldClaudeResume(ctx, root, []string{"--resume", id})
}

// checkNativeTranscript looks for the session an engine is asked to resume in
// that engine's own store. Only a complete search without a match is
// errNativeTranscriptMissing. An engine's error text never proves absence: it
// shares the stream with what the model and its commands printed.
func checkNativeTranscript(engine, id string) error {
	if engine == config.EngineKimi {
		return checkKimiTranscript(id)
	}
	if _, err := uuid.Parse(id); err != nil {
		return fmt.Errorf("invalid native session UUID: %w", err)
	}
	root, err := sessionguard.Root(engine)
	if err != nil {
		return err
	}
	switch engine {
	case config.EngineCodex:
		return checkCodexTranscript(root, id)
	case config.EngineClaude:
		err := checkProjectTranscript(filepath.Join(root, "projects"), id+".jsonl")
		if errors.Is(err, errNativeTranscriptMissing) && housekeeping.ClaudeSessionSetAside(root, id) {
			return errNativeTranscriptSetAside
		}
		return err
	case config.EngineGrok:
		return checkProjectTranscript(filepath.Join(root, "sessions"), filepath.Join(id, "summary.json"))
	}
	return errors.New("unknown engine")
}

// checkProjectTranscript finds name below one of the project directories.
func checkProjectTranscript(root, name string) error {
	projects, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return errNativeTranscriptMissing
	}
	if err != nil {
		return err
	}
	for _, project := range projects {
		if !project.IsDir() && project.Type()&os.ModeSymlink == 0 {
			continue
		}
		state, err := os.Stat(filepath.Join(root, project.Name(), name))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if !state.Mode().IsRegular() || state.Size() == 0 {
			return errors.New("native session transcript is not a nonempty regular file")
		}
		return nil
	}
	return errNativeTranscriptMissing
}

// checkCodexTranscript finds the rollout file. Codex compresses the rollout of
// an idle session to .jsonl.zst and still resumes it.
func checkCodexTranscript(root, id string) error {
	found, unproven := false, false
	for _, sub := range []string{"sessions", "archived_sessions"} {
		dir, err := filepath.EvalSymlinks(filepath.Join(root, sub))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		err = filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
			if os.IsNotExist(err) {
				return nil // moved to the archive or compressed meanwhile
			}
			if err != nil {
				return err
			}
			if entry.IsDir() {
				return nil
			}
			if !strings.HasSuffix(strings.TrimSuffix(entry.Name(), ".zst"), "-"+id+".jsonl") {
				unproven = unproven || entry.Type()&os.ModeSymlink != 0
				return nil
			}
			if state, err := os.Stat(path); err == nil && state.Mode().IsRegular() && state.Size() > 0 {
				found = true
				return filepath.SkipAll
			}
			return errors.New("native session transcript is not a nonempty regular file")
		})
		if err != nil {
			return err
		}
		if found {
			return nil
		}
	}
	if unproven {
		return errNativeTranscriptUnproven
	}
	return errNativeTranscriptMissing
}
