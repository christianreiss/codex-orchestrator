package lifecycle

import (
	"context"
	"encoding/json"
	"os"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
)

// Native adoption evidence for a Claude switch (cxx 0.9.222).
//
// The switch itself completes on the write: the file holds the new account,
// the notice and the repair flag keep their meaning. Whether Claude Code runs
// on it is another question. It rereads .credentials.json when the file's
// mtime moved, in the OAuth check that runs before every model request
// (docs/interface-clx.md, "Mid-turn switch"). Nothing Claude Code hands to a
// hook or to the statusline names the account (the statusline's rate_limits
// are the last response's windows, not an identity), so the strongest signal
// the wrapper can observe is a request boundary after the rewrite: a gate
// hook of this launch recorded a thread in the `model` phase (a model
// request follows: UserPromptSubmit, PostToolBatch, PreCompact,
// SubagentStart, a Stop that was blocked) later than the credentials file's
// mtime. That request reloads the file, so it is reported as
// accountpool.AdoptedReload. PreToolUse, Stop and the rest can follow a
// request that was sent before the write and prove nothing.
//
// The file must still be the bound account's at that moment: unchanged since
// the committed write, or changed long enough ago (claudeAdoptionSettle) that
// the background sync would have raised the repair flag for another
// account's login (a late refresh of the account left saves over the new
// file). A raised repair flag shows no adoption.

// claudeAdoptionSettle is how old a change of the credentials file the
// switch did not write must be before a request after it counts.
var claudeAdoptionSettle = 10 * time.Second

// claudeAdoption is the signal of one armed adoption.
type claudeAdoption struct {
	gateDir  string
	authPath string
	// committed is the credential pair the switch wrote (nil: a sibling's
	// switch, adopted from the heartbeat).
	committed     json.RawMessage
	repairPending func() bool
	// current reads the credentials file (tests replace it).
	current func() (json.RawMessage, bool)
	now     func() time.Time
}

func newClaudeAdoption(ctx context.Context, pool *accountpool.Context, authPath string, committed json.RawMessage) *claudeAdoption {
	return &claudeAdoption{
		gateDir: pool.GateDir(), authPath: authPath, committed: committed, repairPending: pool.RepairPending,
		current: func() (json.RawMessage, bool) {
			rctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			snap, err := claude.ReadAuthSnapshotContext(rctx, false)
			return snap.Raw, err == nil && snap.Usable
		},
		now: time.Now,
	}
}

// seen reports a model-request boundary of this launch after the file's
// last change, with the file still the bound account's.
func (s *claudeAdoption) seen() bool {
	if s.gateDir == "" {
		// No gate hooks in this launch: nothing to observe.
		return false
	}
	stat, err := os.Stat(s.authPath)
	if err != nil {
		return false
	}
	written := stat.ModTime()
	boundary := false
	for _, t := range accountgate.Threads(s.gateDir) {
		if t.Phase == accountgate.PhaseModel && t.At.After(written) {
			boundary = true
			break
		}
	}
	if !boundary || s.repairPending() {
		return false
	}
	if s.committed != nil {
		if raw, ok := s.current(); ok && claude.SameCredentialPair(raw, s.committed) {
			return true
		}
	}
	// Not the pair the switch wrote (a rotation since, or a sibling's
	// switch): trust it only once the sync had time to flag another login.
	return s.now().Sub(written) >= claudeAdoptionSettle
}
