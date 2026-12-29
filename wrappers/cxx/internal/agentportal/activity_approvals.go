package agentportal

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type approvalKey struct {
	agent, tool string
}

// approvalNoticeAfter is how long one uninterrupted wait lasts before the
// receiver sends its single attention event. Claude Code blocks an unattended
// root prompt by itself after two minutes, without a hook; the margin lets the
// transcript show that before the notice would go out for a wait already over.
const approvalNoticeAfter = 2*time.Minute + 10*time.Second

// approvalScanMax bounds one transcript read; a longer tail is read in parts
// on the next polls.
const approvalScanMax = 1 << 20

// waitingApproval is where the end of one wait becomes visible when no hook
// reports it: the agent's transcript records the tool's result.
type waitingApproval struct {
	transcript string
	offset     int64
}

// One notice per uninterrupted wait, however many threads need approval.
// The broker guards this state with nativeMu.
//
// Claude Code reports the start of a wait (PermissionRequest, without a
// tool_use_id) but not every end. Rejecting a root prompt (Esc or No), its own
// two-minute block of an unattended prompt, and stopping a subagent while its
// prompt is open (TaskStop or the terminal) fire no PostToolUse, Stop or
// SubagentStop. Each of them writes the tool's result to the transcript of the
// agent that asked, so a wait also ends once that result is there.
type claudeApprovals struct {
	native   string
	pending  map[approvalKey]waitingApproval
	since    time.Time
	noticeID string
	// The tool each agent started last; PermissionRequest follows its PreToolUse.
	lastTool map[string]string
}

var claudeAgentIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// approvalTranscript is the transcript the agent writes its tool results to:
// the session's own for the root, `<session>/subagents/agent-<id>.jsonl` for a
// subagent. Empty when the hook named no usable path.
func approvalTranscript(root, agent string) string {
	if !filepath.IsAbs(root) || filepath.Ext(root) != ".jsonl" || filepath.Clean(root) != root {
		return ""
	}
	if agent == "" {
		return root
	}
	if !claudeAgentIDPattern.MatchString(agent) {
		return ""
	}
	return filepath.Join(strings.TrimSuffix(root, ".jsonl"), "subagents", "agent-"+agent+".jsonl")
}

func (a *claudeApprovals) observe(h ActivityHook, now time.Time) {
	if h.AgentID == "" && (h.Event == "SessionEnd" ||
		(h.Event == "SessionStart" && h.Source != "compact")) {
		*a = claudeApprovals{native: h.NativeID}
	}
	if h.Event == "SubagentStop" && h.AgentID == "" {
		return
	}
	switch h.Event {
	case "PreToolUse":
		if h.ToolUseID != "" {
			if a.lastTool == nil {
				a.lastTool = make(map[string]string)
			}
			a.lastTool[h.AgentID] = h.ToolUseID
		}
	case "PermissionRequest":
		tool := h.ToolUseID
		if tool == "" {
			tool = a.lastTool[h.AgentID]
		}
		if len(a.pending) == 0 {
			a.pending = make(map[approvalKey]waitingApproval)
			a.since, a.noticeID = now, newUUID()
		}
		wait := waitingApproval{}
		if path := approvalTranscript(h.Transcript, h.AgentID); path != "" && tool != "" {
			wait.transcript = path
			// Anything written before the request cannot be its result.
			if info, err := os.Stat(path); err == nil {
				wait.offset = info.Size()
			}
		}
		a.pending[approvalKey{agent: h.AgentID, tool: tool}] = wait
	case "UserPromptSubmit":
		// A root prompt dialog holds the root turn: a new root prompt means
		// the root's own wait is over (rejected, or blocked by Claude Code).
		// A subagent's prompt can stay open across root prompts.
		if h.AgentID == "" {
			a.clear("", "", true)
		}
	case "PostToolUse", "PostToolUseFailure", "PermissionDenied":
		a.clear(h.AgentID, h.ToolUseID, h.ToolUseID == "")
	case "Stop", "StopFailure", "SubagentStop":
		a.clear(h.AgentID, "", true)
	}
}

// clear ends the agent's wait for one tool, or all of its waits. A wait whose
// tool is unknown ends with any of the agent's tool results.
func (a *claudeApprovals) clear(agent, tool string, all bool) {
	for waiting := range a.pending {
		if waiting.agent == agent && (all || waiting.tool == "" || waiting.tool == tool) {
			delete(a.pending, waiting)
		}
	}
}

// reconcile ends the waits whose tool result the transcript now records.
func (a *claudeApprovals) reconcile() {
	for key, wait := range a.pending {
		if wait.transcript == "" || key.tool == "" {
			continue
		}
		done, offset := toolResultWritten(wait.transcript, key.tool, wait.offset)
		if done {
			delete(a.pending, key)
			continue
		}
		wait.offset = offset
		a.pending[key] = wait
	}
}

// toolResultWritten reads the transcript from offset and reports whether it
// records a result for tool, plus the offset to continue from. Only the tool
// ID is matched; nothing of the transcript is kept.
func toolResultWritten(path, tool string, offset int64) (bool, int64) {
	return transcriptRecords(path, []byte(`"tool_use_id":"`+tool+`"`), offset)
}

// interruptMarker starts the text block Claude Code writes to the transcript
// when the operator interrupts a turn (Esc), with or without a running tool.
// Quotes inside prompts and tool output are escaped there, so text that merely
// mentions the marker does not match.
var interruptMarker = []byte(`"text":"[Request interrupted by user`)

// turnInterrupt finds the end of a root turn that no hook reports: an
// interrupt fires neither Stop nor StopFailure. The broker guards it with
// nativeMu.
type turnInterrupt struct {
	transcript string
	offset     int64
}

// observe starts over at every root hook: only what is written after the
// newest one can end the turn it belongs to.
func (i *turnInterrupt) observe(h ActivityHook) {
	*i = turnInterrupt{}
	path := approvalTranscript(h.Transcript, "")
	if path == "" {
		return
	}
	if info, err := os.Stat(path); err == nil {
		*i = turnInterrupt{transcript: path, offset: info.Size()}
	}
}

func (i *turnInterrupt) written() bool {
	if i.transcript == "" {
		return false
	}
	done, offset := transcriptRecords(i.transcript, interruptMarker, i.offset)
	i.offset = offset
	return done
}

// transcriptRecords reads the transcript from offset and reports whether it
// contains needle, plus the offset to continue from.
func transcriptRecords(path string, needle []byte, offset int64) (bool, int64) {
	file, err := os.Open(path)
	if err != nil {
		return false, offset
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() <= offset {
		return false, offset
	}
	chunk := make([]byte, min(info.Size()-offset, approvalScanMax))
	n, err := file.ReadAt(chunk, offset)
	if err != nil && err != io.EOF {
		return false, offset
	}
	chunk = chunk[:n]
	if bytes.Contains(chunk, needle) {
		return true, offset + int64(n)
	}
	// Keep a needle's length so a match split across two reads is found.
	next := offset + int64(n) - int64(len(needle)-1)
	return false, max(next, offset)
}
