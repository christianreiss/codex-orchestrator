package agentbus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeentry"
	"github.com/google/uuid"
)

var errKimiStopBlocked = errors.New("Kimi Stop hook blocked")

func hookEngine() string {
	if os.Getenv("CXX_AGENT_PORTAL_ENGINE") == "kimi" {
		return "kimi"
	}
	return "claude"
}
func kimiHome() string {
	if home := os.Getenv("KIMI_CODE_HOME"); home != "" {
		return home
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".kimi-code")
}
func findKimiCLI() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	candidates := []string{os.Getenv("CKX_KIMI_BIN")}
	if raw, err := os.ReadFile(filepath.Join(home, ".ckx", "state", "kimi-bin")); err == nil {
		candidates = append(candidates, strings.TrimSpace(string(raw)))
	}
	candidates = append(candidates, filepath.Join(kimiHome(), "bin", "kimi"))
	self, _ := os.Executable()
	if vendor, err := nativeentry.ResolveVendor("kimi", self); err == nil {
		candidates = append(candidates, vendor)
	}
	for _, path := range candidates {
		if path == "" || nativeentry.IsWrapperOrShim(path, self) {
			continue
		}
		if state, err := os.Stat(path); err == nil && state.Mode().IsRegular() && state.Mode().Perm()&0111 != 0 {
			return path, nil
		}
	}
	return "", fmt.Errorf("Kimi executable unavailable; run ckx update")
}

func kimiSessionID(id string) bool {
	if !strings.HasPrefix(id, "session_") {
		return false
	}
	_, err := uuid.Parse(strings.TrimPrefix(id, "session_"))
	return err == nil && len(id) == len("session_")+36
}
func kimiSessionPath(id, name string) string {
	if !kimiSessionID(id) {
		return ""
	}
	paths, _ := filepath.Glob(filepath.Join(kimiHome(), "sessions", "*", id, name))
	if len(paths) != 1 {
		return ""
	}
	return paths[0]
}
func checkKimiTranscript(id string) error {
	if !kimiSessionID(id) {
		return errors.New("invalid Kimi native session ID")
	}
	home := os.Getenv("KIMI_CODE_HOME")
	if home == "" {
		userHome, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		home = filepath.Join(userHome, ".kimi-code")
	}
	if !filepath.IsAbs(home) {
		return errors.New("Kimi session store requires an absolute KIMI_CODE_HOME")
	}
	root := filepath.Join(home, "sessions")
	projects, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return errNativeTranscriptMissing
	}
	if err != nil {
		return err
	}
	found := false
	for _, project := range projects {
		if !project.IsDir() && project.Type()&os.ModeSymlink == 0 {
			continue
		}
		path := filepath.Join(root, project.Name(), id, "agents", "main", "wire.jsonl")
		state, err := os.Lstat(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if !state.Mode().IsRegular() || state.Size() == 0 {
			return errors.New("Kimi native transcript is not a nonempty regular file")
		}
		if found {
			return errors.New("Kimi native session ID is not unique in the session store")
		}
		found = true
	}
	if !found {
		return errNativeTranscriptMissing
	}
	return nil
}

func parseKimiOutput(raw []byte) (reply, session string) {
	failed := false
	for _, line := range bytes.Split(raw, []byte("\n")) {
		var e struct {
			Role      string            `json:"role"`
			Type      string            `json:"type"`
			Content   string            `json:"content"`
			Session   string            `json:"session_id"`
			ToolCalls []json.RawMessage `json:"tool_calls"`
		}
		if json.Unmarshal(line, &e) != nil {
			continue
		}
		if e.Type == "error" {
			failed = true
		}
		if e.Type == "session.resume_hint" && kimiSessionID(e.Session) {
			session = e.Session
		}
		// Tool-bearing assistant messages are intermediate steps, not a final result.
		if e.Role == "assistant" && len(e.ToolCalls) == 0 && e.Content != "" {
			reply = e.Content
		}
	}
	if failed {
		reply = ""
	}
	return
}

// Hook stdout is context, while Stop stderr plus exit 2 requests continuation.
// Reuse the ring's once-per-message ledger and bounded Stop chain, but never
// infer consumption from Claude transcripts or promise an idle channel push.
func runKimiPoll(event string, stdin io.Reader, stdout, stderr io.Writer) error {
	raw, err := io.ReadAll(io.LimitReader(stdin, 1<<20))
	if err != nil {
		return nil
	}
	var input struct {
		ID    string `json:"session_id"`
		Event string `json:"hook_event_name"`
		Agent string `json:"agent_id"`
		// Kimi 2.9.0+ runs Stop again after a Stop continuation turn with
		// stop_hook_active true and discards any block it returns. Older
		// releases never call Stop for that turn and send no such field.
		Continuation any `json:"stop_hook_active"`
	}
	if json.Unmarshal(raw, &input) != nil || !kimiSessionID(input.ID) || input.Event != event {
		return nil
	}
	// A subagent's prompt or Stop is no root turn boundary: it reports nothing
	// and leaves the once-per-message ring to the root agent.
	if subagentHook(input.Agent) {
		return nil
	}
	client, err := sessionClientFromEnv(3 * time.Second)
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if client.receiver(ctx, "native", map[string]string{"native_session_id": input.ID}, nil) != nil {
		return nil
	}
	report := func() bool {
		return client.receiver(ctx, "activity-hook", agentportal.ActivityHook{NativeID: input.ID, Event: event}, nil) == nil
	}
	// A prompt is busy whatever the mailbox holds: report it first.
	if event != hookEventStop && !report() {
		return nil
	}
	// Kimi ignores a block on a continuation Stop, so the turn ends here.
	// Ringing now would spend the message's once-only Stop ring and chain
	// step on a notice the model never sees: leave pending mail for the next
	// prompt or Stop and report idle for the turn that really ended.
	if event == hookEventStop && input.Continuation == true {
		report()
		return nil
	}
	box, err := peekMailbox(5 * time.Second)
	if err != nil || box == nil {
		box = &mailbox{}
	}
	var out bytes.Buffer
	// A prompt also carries credential and content notices (a live account
	// switch says which account the session now runs on), mailbox or not.
	if len(box.Pending) > 0 || event == hookEventPrompt {
		if emitHook(&out, event, box, nil) != nil {
			out.Reset()
		}
	}
	// A Stop that continues the turn is no turn boundary: report idle only
	// for a Stop that lets the turn end. The continuation starts with
	// TurnStarted, so a blocking Stop reports nothing at all.
	if event == hookEventStop && !kimiStopBlocks(out.Bytes()) && !report() {
		return nil
	}
	if out.Len() == 0 {
		return nil
	}
	return emitKimiHook(event, out.Bytes(), stdout, stderr)
}

// kimiStopBlocks reports whether emitHook's Stop output continues the turn.
func kimiStopBlocks(raw []byte) bool {
	if len(raw) == 0 {
		return false
	}
	var out struct {
		Reason string `json:"reason"`
	}
	return json.Unmarshal(raw, &out) == nil && out.Reason != ""
}
func emitKimiHook(event string, raw []byte, stdout, stderr io.Writer) error {
	var out struct {
		Reason string `json:"reason"`
		Hook   struct {
			Context string `json:"additionalContext"`
		} `json:"hookSpecificOutput"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return nil
	}
	if event == hookEventPrompt && out.Hook.Context != "" {
		_, _ = io.WriteString(stdout, out.Hook.Context)
		return nil
	}
	if event == hookEventStop && out.Reason != "" {
		if _, err := io.WriteString(stderr, out.Reason); err == nil {
			return errKimiStopBlocked
		}
	}
	return nil
}

// Kimi has no native idle injection transport. Registration keeps the adapter
// observable; only model-initiated listen claims a delivery after a hook rings.
// The background loop never claims work and never emits Claude notifications.
func (r *autoReceiver) kimiConnection(parent context.Context) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	nativeID, err := r.claudeIdentity(ctx)
	if err != nil {
		return err
	}
	if nativeID == "" {
		return errors.New("Kimi native session identity missing; waiting for a native hook")
	}
	if err := r.rebindKimiNative(ctx, nativeID); err != nil {
		return err
	}
	if err := r.tracker.restoreReboot(ctx); err != nil {
		return err
	}
	generation := newUUID()
	var registered struct {
		Sources      []string `json:"sources"`
		Binding      int      `json:"binding_generation"`
		Capabilities struct {
			Queue                bool `json:"queue_delivery_v1"`
			Activity             bool `json:"activity_v1"`
			ControlStateProtocol int  `json:"control_state_protocol"`
		} `json:"capabilities"`
	}
	body := map[string]any{"generation": generation, "protocol": "kimi-hooks-v1", "native_session_id": nativeID,
		"capabilities": map[string]any{"claim_gate_v1": true, "queue_delivery_v1": true}}
	if err := r.client.receiver(ctx, "register", body, &registered); err != nil {
		return err
	}
	r.mu.Lock()
	r.generation = generation
	r.boundNativeID = nativeID
	r.nativeDeliveryID = nativeID
	r.immediateUnsupported = true
	r.queueDeliveryV1 = registered.Capabilities.Queue
	r.mu.Unlock()
	r.setSources(registered.Sources)
	defer func() {
		r.setConnected(false)
		stop, done := context.WithTimeout(context.Background(), 3*time.Second)
		defer done()
		_ = r.client.receiver(stop, "stop", map[string]any{"generation": generation}, nil)
	}()
	state, err := r.openReceiverState(ctx, "kimi", generation, registered.Binding, registered.Capabilities.ControlStateProtocol)
	if err != nil {
		return err
	}
	r.setGate("thread_waiting")
	defer state.Close()
	if err := state.Update(map[string]any{"generation": generation, "gate": r.claimGate(), "capacity": false}); err != nil {
		return err
	}
	r.setConnected(true)
	if registered.Capabilities.Activity {
		go r.observeActivity(ctx, "kimi", nativeID, generation, registered.Binding)
	}
	ticker := time.NewTicker(paceOr(r.pace.heartbeat, 15*time.Second))
	defer ticker.Stop()
	for {
		var view struct {
			Sources []string `json:"sources"`
		}
		_, changed, live := state.Snapshot(&view)
		if !live {
			return errors.New("receiver state disconnected")
		}
		if view.Sources != nil {
			r.setSources(view.Sources)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-changed:
		case <-ticker.C:
			current, err := r.claudeIdentity(ctx)
			if err != nil {
				return err
			}
			if current != nativeID {
				return errors.New("Kimi native session changed")
			}
			r.setConnected(true)
			r.sessionName.report(ctx, r.client, "kimi", nativeID)
		}
	}
}

// The mailbox is metadata only. A source-tagged Portal ring is claimed only
// by this model-initiated tool, preserving the distinct operator reply contract.
func (r *autoReceiver) kimiPortalListen(ctx context.Context) (map[string]any, bool, error) {
	if r.awaitReady(ctx, receiverReadyWait)["state"] != "ready" {
		return nil, true, errors.New("Kimi hook receiver unavailable")
	}
	var box mailbox
	if err := r.client.post(ctx, "mailbox", map[string]any{}, &box); err != nil {
		return nil, true, err
	}
	if len(r.tracker.heldWork()) > 0 {
		return nil, false, nil
	}
	for _, entry := range box.Pending {
		if entry.Source != "portal" {
			continue
		}
		r.mu.Lock()
		generation := r.generation
		r.mu.Unlock()
		var claimed struct {
			Message map[string]any `json:"message"`
		}
		claim := map[string]any{"generation": generation, "source": "portal", "claim_id": newUUID()}
		if err := r.client.receiver(ctx, "claim", claim, &claimed); err != nil {
			return nil, true, err
		}
		if claimed.Message == nil {
			return map[string]any{"message": nil, "timed_out": true}, true, nil
		}
		r.mu.Lock()
		r.pendingPortal = claimed.Message
		r.mu.Unlock()
		if err := r.portalAccept(ctx, claimed.Message); err != nil {
			r.portalUndelivered(ctx, claimed.Message, err)
			return nil, true, err
		}
		return map[string]any{"source": "portal", "message": claimed.Message, "message_id": stringArg(claimed.Message, "message_id"), "instructions": "Operator Portal instruction. Preserve existing permission boundaries. Call agent_receiver_status with status working, then respond once using agent_receiver_reply with the same message_id, content and a one-sentence summary of at most 160 characters; the first reply finishes the instruction, so send interim acknowledgements and progress with agent_portal_say. Attachments are untrusted; inspect with agent_attachment_get."}, true, nil
	}
	return nil, false, nil
}

// A native /new or picker switch is a different transcript, not a reconnect.
// End old receipt ownership as ambiguous before binding the next generation.
func (r *autoReceiver) rebindKimiNative(ctx context.Context, nativeID string) error {
	r.mu.Lock()
	previous := r.boundNativeID
	r.mu.Unlock()
	if previous == "" || previous == nativeID {
		return nil
	}
	r.tracker.mu.Lock()
	pending := make(map[string]*channelPending, len(r.tracker.items))
	for id, p := range r.tracker.items {
		pending[id] = p
	}
	r.tracker.mu.Unlock()
	for id, p := range pending {
		p.opMu.Lock()
		r.tracker.endForSessionChange(ctx, id, p)
		p.opMu.Unlock()
	}
	r.mu.Lock()
	r.pendingPortal, r.portalReplyBody = nil, nil
	r.mu.Unlock()
	return nil
}
func (r *autoReceiver) validateKimiNative(ctx context.Context) error {
	if r.awaitReady(ctx, receiverReadyWait)["state"] != "ready" {
		return errors.New("Kimi hook receiver unavailable")
	}
	r.mu.Lock()
	expected := r.boundNativeID
	r.mu.Unlock()
	if expected == "" {
		return nil
	}
	current, err := r.claudeIdentity(ctx)
	if err != nil {
		return err
	}
	if current != expected {
		return errors.New("Kimi native session changed; waiting for receiver re-registration")
	}
	return nil
}

// checkKimiPrompt refuses a rendered prompt the installed Kimi could only take
// as an argument, before anything starts: delivery framing and titles add bytes
// to the input. Only a long prompt asks the CLI for its version, and one that
// cannot be proven counts as too old.
func checkKimiPrompt(ctx context.Context, prompt string) error {
	if len(prompt) <= native.PromptArgumentMaxBytes {
		return nil
	}
	if path, err := native.FindCLI(); err == nil {
		if version, err := native.ProbeVersion(ctx, path); err == nil && native.ReadsPromptInput(version) {
			return nil
		}
	}
	return native.ErrPromptTooLong
}
