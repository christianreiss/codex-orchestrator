package agentbus

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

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

// nativeSetAsideWait bounds how long a resume waits for a Claude session that
// housekeeping has set aside, as clx does at launch.
var nativeSetAsideWait = 2 * time.Minute

// holdNativeResume takes the housekeeping fence of a Claude session about to
// be resumed and looks for its transcript (checkNativeTranscript). It waits
// while a run has the session set aside, so a session the run keeps is found,
// and the run keeps a session whose fence is held. Past nativeSetAsideWait it
// goes ahead without the fence, and a session still set aside is
// errNativeTranscriptSetAside, never missing. Release the fence once the
// native process has ended. Codex, Grok and Kimi are only checked: their
// runs move sessions under the exclusive maintenance lock, with no native
// process running and a server reservation, and this fence does not cover
// them.
func holdNativeResume(ctx context.Context, engine, id string) (func(), error) {
	release := func() {}
	if engine != config.EngineClaude {
		return release, checkNativeTranscript(engine, id)
	}
	deadline := time.Now().Add(nativeSetAsideWait)
	if root, err := sessionguard.Root(engine); err == nil {
		fenceCtx, cancel := context.WithDeadline(ctx, deadline)
		release, err = housekeeping.HoldClaudeResume(fenceCtx, root, []string{"--resume", id})
		cancel()
		if err != nil && ctx.Err() != nil {
			return func() {}, err
		}
		if err != nil {
			release = func() {} // past the bound: go ahead unfenced
		}
	}
	for {
		// A run may set the session aside after the fence was taken; it then
		// moves it back, because the fence is held.
		err := checkNativeTranscript(engine, id)
		if !errors.Is(err, errNativeTranscriptSetAside) || !time.Now().Before(deadline) {
			return release, err
		}
		select {
		case <-ctx.Done():
			release()
			return func() {}, ctx.Err()
		case <-time.After(min(200*time.Millisecond, time.Until(deadline))):
		}
	}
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
