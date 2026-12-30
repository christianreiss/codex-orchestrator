package agentbus

// Further coordination inside one busy spell.
//
// A busy spell takes one immediate insertion, so that peers cannot flood a
// running turn. A turn can last an hour, though, and the one slot was spent by
// whatever came first: a later "stop all load" stayed queued until the turn
// ended (feedback 0cf753ef). Coordination therefore may follow the first
// insertion, under the same protection: the insertions are at least
// immediateCoordinationEvery apart, the server bundles what waits meanwhile
// into one bounded batch in dispatch order, and there is still only one
// unfinished insertion. The next one waits until the native transcript shows
// that the model was given the previous one; that proof finishes it, as the end
// of the turn would. Without the proof the slot stays closed. Ordinary
// information and progress never take this path.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
	"github.com/google/uuid"
)

const (
	immediateCoordinationEvery = time.Minute
	// Reading a transcript costs more than a claim, so a missing proof is
	// looked for at this pace.
	immediateConsumedCheckEvery = 15 * time.Second
)

// coordinationDue reports that this busy spell has spent its ordinary insertion
// and enough time has passed since the last one.
func (r *autoReceiver) coordinationDue(now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.immediateCoordination && r.immediateUsed && !r.immediateAt.IsZero() &&
		now.Sub(r.immediateAt) >= paceOr(r.pace.immediate, immediateCoordinationEvery)
}

// releaseConsumedImmediate finishes held insertions that the native transcript
// shows were given to the model. Accepted work never qualifies.
func (r *autoReceiver) releaseConsumedImmediate(ctx context.Context, now time.Time) {
	if now.Before(r.consumedCheckAt) {
		return
	}
	r.tracker.mu.Lock()
	var held []heldDelivery
	for id, p := range r.tracker.items {
		if p.immediate && p.workKind == "" && !p.admissionPending() && !p.nativeAt.IsZero() {
			held = append(held, heldDelivery{MessageID: id})
		}
	}
	r.tracker.mu.Unlock()
	if len(held) == 0 {
		return
	}
	r.consumedCheckAt = now.Add(min(paceOr(r.pace.immediate, immediateCoordinationEvery), immediateConsumedCheckEvery))
	var seen []string
	for id := range r.consumedInsertions(held) {
		seen = append(seen, id)
	}
	if len(seen) > 0 {
		_, _ = r.tracker.releaseSeen(ctx, seen) // what fails stays held; a later check retries
	}
}

func (r *autoReceiver) consumedInsertions(held []heldDelivery) map[string]bool {
	r.mu.Lock()
	queue := r.queue
	r.mu.Unlock()
	var path string
	var userText func([]byte) string
	switch q := queue.(type) {
	case nil:
		return seenInTranscript(claudeTranscriptPath(r.boundNativeID), held)
	case *nativeQueue:
		path, userText = q.rolloutPath(), codexUserText
	case *grokQueue:
		path, userText = grokUpdatesPath(r.boundNativeID), grokUserText
	}
	// An idle session can hold an insertion its engine dropped with the
	// interrupted turn. A transcript that proved nothing is read again only
	// once it has changed.
	info, err := os.Stat(path)
	if err != nil || r.unproven != nil && os.SameFile(r.unproven, info) && r.unproven.Size() == info.Size() {
		return nil
	}
	seen := consumedInRecords(path, held, userText)
	r.unproven = nil
	if len(seen) == 0 {
		r.unproven = info
	}
	return seen
}

// consumedInRecords looks through the newest part of a native JSONL transcript
// for a user message that carries a held delivery. A tool result, a queue entry
// or an admission event that names the same id is no proof.
func consumedInRecords(path string, held []heldDelivery, userText func([]byte) string) map[string]bool {
	seen := map[string]bool{}
	if path == "" {
		return seen
	}
	data, _, err := readTranscriptTail(path)
	if err != nil {
		return seen
	}
	reader := bufio.NewReaderSize(bytes.NewReader(data), 1<<20)
	for len(seen) < len(held) {
		line, err := readTranscriptLine(reader)
		for _, h := range held {
			if !seen[h.MessageID] && bytes.Contains(line, []byte(h.MessageID)) &&
				strings.Contains(userText(line), `"message_id":"`+h.MessageID+`"`) {
				seen[h.MessageID] = true
			}
		}
		if err != nil {
			break
		}
	}
	return seen
}

// Codex drains a steered message into its history, and so into the rollout,
// right before the model request that carries it (codex-rs record_pending_input).
func codexUserText(line []byte) string {
	var record struct {
		Type    string `json:"type"`
		Payload struct {
			Type    string `json:"type"`
			Role    string `json:"role"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"payload"`
	}
	if json.Unmarshal(line, &record) != nil || record.Type != "response_item" || record.Payload.Type != "message" || record.Payload.Role != "user" {
		return ""
	}
	var text strings.Builder
	for _, block := range record.Payload.Content {
		text.WriteString(block.Text)
	}
	return text.String()
}

// Grok writes the user chunk of an interjection only after its text was handed
// to the conversation (grok-build drain_pending_interjections). The chunk shows
// a long text cut and keeps the whole one as displayText.
func grokUserText(line []byte) string {
	var record struct {
		Method string `json:"method"`
		Params struct {
			Update struct {
				Kind    string `json:"sessionUpdate"`
				Content struct {
					Text string `json:"text"`
					Meta struct {
						DisplayText string `json:"displayText"`
					} `json:"_meta"`
				} `json:"content"`
			} `json:"update"`
		} `json:"params"`
	}
	if json.Unmarshal(line, &record) != nil || record.Method != "session/update" || record.Params.Update.Kind != "user_message_chunk" {
		return ""
	}
	return record.Params.Update.Content.Text + "\n" + record.Params.Update.Content.Meta.DisplayText
}

func grokUpdatesPath(id string) string {
	if _, err := uuid.Parse(id); err != nil {
		return ""
	}
	root, err := sessionguard.Root(config.EngineGrok)
	if err != nil {
		return ""
	}
	paths, _ := filepath.Glob(filepath.Join(root, "sessions", "*", id, "updates.jsonl"))
	if len(paths) != 1 {
		return ""
	}
	return paths[0]
}

// rolloutPath is the bound thread's own rollout file as the app-server names it.
func (q *nativeQueue) rolloutPath() string {
	var read struct {
		Thread struct {
			ID   string `json:"id"`
			Path string `json:"path"`
		} `json:"thread"`
	}
	if q.call("thread/read", map[string]any{"threadId": q.thread, "includeTurns": false}, &read) != nil ||
		read.Thread.ID != q.thread || !filepath.IsAbs(read.Thread.Path) || !strings.HasSuffix(read.Thread.Path, "-"+q.thread+".jsonl") {
		return ""
	}
	if info, err := os.Lstat(read.Thread.Path); err != nil || !info.Mode().IsRegular() {
		return ""
	}
	return read.Thread.Path
}
