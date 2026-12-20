package agentbus

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
	"github.com/google/uuid"
)

// The transcript bundle is a redacted, plain-text excerpt of the calling
// session's own native transcript, so the Fleet Advisor sees what the caller
// saw. Only its newest part is kept.
const (
	transcriptBundleLimit = 200 << 10 // the whole uploaded file
	transcriptTailLimit   = 32 << 20  // read from the end of the native file
	transcriptItemLimit   = 2 << 10   // one tool call's arguments or one tool result
	transcriptTextLimit   = 32 << 10  // one user or assistant message
	transcriptHeaderSpace = 2 << 10
	// redactMargin is kept past a clip point while redacting, so a secret
	// that straddles the cut still matches its pattern.
	redactMargin = 4 << 10
)

type transcriptEntry struct {
	label string // user, assistant, summary, event, tool call <name>, tool result, raw
	text  string
}

type transcriptExcerpt struct {
	format  string
	entries []transcriptEntry
	cwd     string // the session's newest working directory, when recorded
	skipped int    // records a best-effort parser did not understand
	partial bool   // only the file's tail was read
}

func (e *transcriptExcerpt) add(label, text string) {
	if text = strings.TrimSpace(text); text != "" {
		e.entries = append(e.entries, transcriptEntry{label: label, text: text})
	}
}

// nativeTranscriptPath finds the calling session's transcript in its engine's
// own store, read-only. Grok's transcript file is not documented here: the
// session directory's largest JSONL (else JSON) file other than summary.json
// is taken.
func nativeTranscriptPath(engine, id string) (string, error) {
	switch engine {
	case config.EngineClaude:
		if path := claudeTranscriptPath(id); path != "" {
			return path, nil
		}
	case config.EngineCodex:
		return codexRolloutPath(id)
	case config.EngineKimi:
		if path := kimiSessionPath(id, filepath.Join("agents", "main", "wire.jsonl")); path != "" {
			return path, nil
		}
	case config.EngineGrok:
		return grokTranscriptPath(id)
	default:
		return "", errors.New("unknown engine")
	}
	return "", errors.New("no transcript found")
}

func codexRolloutPath(id string) (string, error) {
	if _, err := uuid.Parse(id); err != nil {
		return "", errors.New("invalid native session id")
	}
	root, err := sessionguard.Root(config.EngineCodex)
	if err != nil {
		return "", err
	}
	found, compressed := "", false
	for _, sub := range []string{"sessions", "archived_sessions"} {
		// WalkDir does not descend a symlinked root; a linked store is common.
		dir, err := filepath.EvalSymlinks(filepath.Join(root, sub))
		if err != nil {
			continue
		}
		_ = filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return nil
			}
			switch {
			case strings.HasSuffix(entry.Name(), "-"+id+".jsonl") && entry.Type().IsRegular():
				found = path
				return filepath.SkipAll
			case strings.HasSuffix(entry.Name(), "-"+id+".jsonl.zst"):
				compressed = true
			}
			return nil
		})
		if found != "" {
			return found, nil
		}
	}
	if compressed {
		return "", errors.New("rollout is compressed (.zst); not supported")
	}
	return "", errors.New("no transcript found")
}

func grokTranscriptPath(id string) (string, error) {
	if _, err := uuid.Parse(id); err != nil {
		return "", errors.New("invalid native session id")
	}
	root, err := sessionguard.Root(config.EngineGrok)
	if err != nil {
		return "", err
	}
	dirs, _ := filepath.Glob(filepath.Join(root, "sessions", "*", id))
	if len(dirs) != 1 {
		return "", errors.New("no transcript found")
	}
	var best string
	var bestSize int64
	bestJSONL := false
	_ = filepath.WalkDir(dirs[0], func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if entry.IsDir() {
			if depth := strings.Count(strings.TrimPrefix(path, dirs[0]), string(filepath.Separator)); depth > 2 {
				return filepath.SkipDir
			}
			return nil
		}
		jsonl := strings.HasSuffix(entry.Name(), ".jsonl")
		if !entry.Type().IsRegular() || entry.Name() == "summary.json" || !jsonl && !strings.HasSuffix(entry.Name(), ".json") {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		if jsonl && !bestJSONL || jsonl == bestJSONL && info.Size() > bestSize {
			best, bestSize, bestJSONL = path, info.Size(), jsonl
		}
		return nil
	})
	if best == "" {
		return "", errors.New("no transcript found")
	}
	return best, nil
}

// readTranscriptTail reads at most transcriptTailLimit bytes from the end,
// starting at a line boundary.
func readTranscriptTail(path string) ([]byte, bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, false, err
	}
	if !info.Mode().IsRegular() {
		return nil, false, errors.New("transcript is not a regular file")
	}
	offset := max(0, info.Size()-transcriptTailLimit)
	data, err := io.ReadAll(io.NewSectionReader(f, offset, info.Size()-offset))
	if err != nil {
		return nil, false, err
	}
	if offset > 0 {
		_, data, _ = bytes.Cut(data, []byte{'\n'})
	}
	return data, offset > 0, nil
}

// loadTranscript reads and parses the calling session's transcript.
func loadTranscript(engine, nativeID string) (transcriptExcerpt, error) {
	if nativeID == "" {
		return transcriptExcerpt{}, errors.New("native session unknown")
	}
	path, err := nativeTranscriptPath(engine, nativeID)
	if err != nil {
		return transcriptExcerpt{}, err
	}
	data, partial, err := readTranscriptTail(path)
	if err != nil {
		return transcriptExcerpt{}, errors.New("transcript unreadable")
	}
	excerpt := parseTranscript(engine, path, data)
	excerpt.partial = partial
	if len(excerpt.entries) == 0 {
		return excerpt, errors.New("transcript has no readable entries")
	}
	return excerpt, nil
}

// parseTranscript uses the engine's own format where it is known (Claude
// JSONL, Codex rollout JSONL). Grok and Kimi formats are not pinned here:
// a best-effort structured reader runs first, and raw lines are the fallback.
func parseTranscript(engine, path string, data []byte) transcriptExcerpt {
	lines := bytes.Split(data, []byte{'\n'})
	var excerpt transcriptExcerpt
	switch engine {
	case config.EngineClaude:
		excerpt = parseClaudeTranscript(lines)
	case config.EngineCodex:
		excerpt = parseCodexRollout(lines)
	default:
		if strings.HasSuffix(path, ".json") {
			lines = jsonDocumentRecords(data)
		}
		excerpt = parseGenericTranscript(lines)
	}
	if len(excerpt.entries) == 0 {
		raw := rawTranscript(bytes.Split(data, []byte{'\n'}))
		raw.cwd = excerpt.cwd
		return raw
	}
	return excerpt
}

var systemReminderBlock = regexp.MustCompile(`(?s)<system-reminder>.*?</system-reminder>`)

// cleanText drops harness reminders, which are system noise to the advisor.
func cleanText(text string) string {
	return systemReminderBlock.ReplaceAllString(text, "")
}

func parseClaudeTranscript(lines [][]byte) transcriptExcerpt {
	excerpt := transcriptExcerpt{format: "claude-jsonl"}
	for _, line := range lines {
		var record struct {
			Type             string `json:"type"`
			Subtype          string `json:"subtype"`
			Cwd              string `json:"cwd"`
			IsMeta           bool   `json:"isMeta"`
			IsSidechain      bool   `json:"isSidechain"`
			IsCompactSummary bool   `json:"isCompactSummary"`
			Message          *struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if len(bytes.TrimSpace(line)) == 0 || json.Unmarshal(line, &record) != nil {
			continue
		}
		if record.Cwd != "" {
			excerpt.cwd = record.Cwd
		}
		if record.Type == "system" && record.Subtype == "compact_boundary" {
			excerpt.add("event", "conversation compacted here")
			continue
		}
		// api-request-blob and the other bookkeeping records repeat or
		// annotate these two; only they are the conversation.
		if record.Type != "user" && record.Type != "assistant" || record.IsMeta || record.IsSidechain || record.Message == nil {
			continue
		}
		role := record.Type
		if record.IsCompactSummary {
			role = "summary"
		}
		var text string
		if json.Unmarshal(record.Message.Content, &text) == nil {
			excerpt.add(role, cleanText(text))
			continue
		}
		var blocks []map[string]any
		_ = json.Unmarshal(record.Message.Content, &blocks)
		for _, block := range blocks {
			addContentBlock(&excerpt, role, block)
		}
	}
	return excerpt
}

// addContentBlock renders one Anthropic- or OpenAI-style content block.
func addContentBlock(excerpt *transcriptExcerpt, role string, block map[string]any) {
	switch kind := stringArg(block, "type"); kind {
	case "text", "input_text", "output_text":
		excerpt.add(role, cleanText(stringArg(block, "text")))
	case "tool_use", "server_tool_use":
		excerpt.add("tool call "+stringArg(block, "name"), compactJSON(block["input"]))
	case "tool_result":
		label := "tool result"
		if boolArg(block, "is_error") {
			label = "tool result (error)"
		}
		excerpt.add(label, cleanText(contentText(block["content"])))
	case "image", "input_image", "image_url":
		excerpt.add(role, "[image omitted]")
	case "document":
		excerpt.add(role, "[document omitted]")
	}
}

// contentText flattens a tool result or message content value.
func contentText(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case string:
		return v
	case []any:
		var parts []string
		for _, item := range v {
			block, ok := item.(map[string]any)
			if !ok {
				parts = append(parts, contentText(item))
				continue
			}
			switch kind := stringArg(block, "type"); {
			case strings.Contains(kind, "image"):
				parts = append(parts, "[image omitted]")
			case block["text"] != nil:
				parts = append(parts, stringArg(block, "text"))
			case kind == "tool_reference":
			default:
				parts = append(parts, compactJSON(block))
			}
		}
		return strings.Join(parts, "\n")
	case map[string]any:
		for _, key := range []string{"output", "content", "text", "result"} {
			if inner, ok := v[key]; ok {
				return contentText(inner)
			}
		}
	}
	return compactJSON(value)
}

// compactJSON renders a tool input on one line; &, < and > stay readable.
func compactJSON(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(value) != nil {
		return ""
	}
	if raw := strings.TrimSuffix(b.String(), "\n"); raw != "null" {
		return raw
	}
	return ""
}

// Codex injects these as user messages; they are instructions, not the
// conversation.
var codexInjectedPrefixes = []string{"<environment_context>", "<user_instructions>", "# AGENTS.md instructions", "<INSTRUCTIONS>", "<permissions instructions>"}

func parseCodexRollout(lines [][]byte) transcriptExcerpt {
	excerpt := transcriptExcerpt{format: "codex-rollout"}
	// event_msg repeats the messages; it is used only by a rollout without
	// response_item messages.
	type tagged struct {
		entry transcriptEntry
		event bool
	}
	var all []tagged
	responseMessages := 0
	add := func(label, text string, event bool) {
		if text = strings.TrimSpace(text); text != "" {
			all = append(all, tagged{transcriptEntry{label, text}, event})
		}
	}
	for _, line := range lines {
		var record struct {
			Type    string         `json:"type"`
			Payload map[string]any `json:"payload"`
		}
		if len(bytes.TrimSpace(line)) == 0 || json.Unmarshal(line, &record) != nil || record.Payload == nil {
			continue
		}
		p := record.Payload
		switch record.Type {
		case "session_meta", "turn_context":
			if cwd := stringArg(p, "cwd"); cwd != "" {
				excerpt.cwd = cwd
			}
		case "compacted":
			add("summary", stringArg(p, "message"), false)
		case "event_msg":
			switch stringArg(p, "type") {
			case "user_message":
				add("user", stringArg(p, "message"), true)
			case "agent_message":
				add("assistant", stringArg(p, "message"), true)
			}
		case "response_item":
			switch stringArg(p, "type") {
			case "message":
				role := stringArg(p, "role")
				if role != "user" && role != "assistant" {
					continue
				}
				items, _ := p["content"].([]any)
				for _, item := range items {
					block, _ := item.(map[string]any)
					text := stringArg(block, "text")
					if role == "user" && hasAnyPrefix(strings.TrimSpace(text), codexInjectedPrefixes) {
						continue
					}
					if strings.Contains(stringArg(block, "type"), "image") {
						text = "[image omitted]"
					}
					if strings.TrimSpace(text) != "" {
						responseMessages++
						add(role, text, false)
					}
				}
			case "function_call":
				add("tool call "+stringArg(p, "name"), stringArg(p, "arguments"), false)
			case "custom_tool_call":
				add("tool call "+stringArg(p, "name"), stringArg(p, "input"), false)
			case "local_shell_call":
				add("tool call local_shell", compactJSON(p["action"]), false)
			case "web_search_call":
				add("tool call web_search", compactJSON(p["action"]), false)
			case "function_call_output", "custom_tool_call_output":
				add("tool result", contentText(p["output"]), false)
			}
		}
	}
	for _, item := range all {
		if !item.event || responseMessages == 0 {
			excerpt.entries = append(excerpt.entries, item.entry)
		}
	}
	return excerpt
}

func hasAnyPrefix(text string, prefixes []string) bool {
	for _, prefix := range prefixes {
		if strings.HasPrefix(text, prefix) {
			return true
		}
	}
	return false
}

// jsonDocumentRecords turns one JSON document (an array of records, or an
// object holding one) into one record per line for the generic reader.
func jsonDocumentRecords(data []byte) [][]byte {
	var doc any
	if json.Unmarshal(data, &doc) != nil {
		return bytes.Split(data, []byte{'\n'})
	}
	if object, ok := doc.(map[string]any); ok {
		for _, key := range []string{"messages", "history", "items", "events", "entries"} {
			if list, ok := object[key].([]any); ok {
				doc = list
				break
			}
		}
	}
	list, ok := doc.([]any)
	if !ok {
		return bytes.Split(data, []byte{'\n'})
	}
	records := make([][]byte, 0, len(list))
	for _, item := range list {
		raw, _ := json.Marshal(item)
		records = append(records, raw)
	}
	return records
}

// parseGenericTranscript reads role/content messages (OpenAI or Anthropic
// shaped, at the top level or under message/payload) and type/payload event
// streams (TurnBegin, ContentPart, ToolCall, ToolCallPart, ToolResult and
// similar). It is best effort: unknown records are counted, not guessed.
func parseGenericTranscript(lines [][]byte) transcriptExcerpt {
	excerpt := transcriptExcerpt{format: "generic-jsonl (best effort)"}
	streaming := false // the last entry is a streamed assistant text
	for _, line := range lines {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var record map[string]any
		if json.Unmarshal(line, &record) != nil {
			excerpt.skipped++
			continue
		}
		for _, key := range []string{"cwd", "work_dir", "workDir"} {
			if cwd := stringArg(record, key); cwd != "" {
				excerpt.cwd = cwd
			}
		}
		before, used := len(excerpt.entries), false
		if message := roleMessage(record); message != nil {
			addRoleMessage(&excerpt, message)
			streaming = false
		} else if kind, payload := eventOf(record); kind != "" {
			streaming, used = addEvent(&excerpt, kind, payload, streaming)
		}
		if len(excerpt.entries) == before && !used {
			excerpt.skipped++
		}
	}
	return excerpt
}

func roleMessage(record map[string]any) map[string]any {
	for _, candidate := range []any{record, record["message"], record["payload"], record["data"]} {
		if m, ok := candidate.(map[string]any); ok && stringArg(m, "role") != "" {
			return m
		}
	}
	return nil
}

func addRoleMessage(excerpt *transcriptExcerpt, message map[string]any) {
	role := strings.ToLower(stringArg(message, "role"))
	switch role {
	case "user", "human":
		role = "user"
	case "assistant", "model", "ai":
		role = "assistant"
	case "tool", "function", "tool_result":
		excerpt.add("tool result", cleanText(contentText(message["content"])))
		return
	default:
		return // system and developer prompts
	}
	switch content := message["content"].(type) {
	case string:
		excerpt.add(role, cleanText(content))
	case []any:
		for _, item := range content {
			if block, ok := item.(map[string]any); ok {
				addContentBlock(excerpt, role, block)
			}
		}
	}
	calls, _ := message["tool_calls"].([]any)
	for _, item := range calls {
		call, _ := item.(map[string]any)
		function, _ := call["function"].(map[string]any)
		if function == nil {
			function = call
		}
		excerpt.add("tool call "+stringArg(function, "name"), compactJSON(function["arguments"]))
	}
}

// eventOf reads {"type": T, "payload": P} at the top level or under message.
func eventOf(record map[string]any) (string, map[string]any) {
	for _, candidate := range []any{record["message"], record} {
		m, ok := candidate.(map[string]any)
		if !ok || stringArg(m, "type") == "" {
			continue
		}
		payload, _ := m["payload"].(map[string]any)
		if payload == nil {
			payload = m
		}
		return strings.ToLower(strings.ReplaceAll(stringArg(m, "type"), "_", "")), payload
	}
	return "", nil
}

// addEvent maps one stream event. It reports whether the newest entry is a
// streamed assistant text that the next text part continues, and whether the
// event extended an existing entry.
func addEvent(excerpt *transcriptExcerpt, kind string, payload map[string]any, streaming bool) (bool, bool) {
	switch kind {
	case "turnbegin", "usermessage", "userinput", "prompt":
		for _, key := range []string{"user_input", "message", "text", "content", "prompt"} {
			if value, ok := payload[key]; ok {
				excerpt.add("user", cleanText(contentText(value)))
				break
			}
		}
	case "contentpart", "textpart", "text", "agentmessage", "assistantmessage":
		partType := stringArg(payload, "type")
		if strings.Contains(partType, "think") || strings.Contains(partType, "reason") {
			return streaming, true
		}
		// Streamed parts keep their own spacing.
		text, _ := payload["text"].(string)
		if text == "" {
			text, _ = payload["message"].(string)
		}
		if strings.TrimSpace(text) == "" && !streaming {
			return streaming, text != ""
		}
		if streaming && len(excerpt.entries) > 0 {
			excerpt.entries[len(excerpt.entries)-1].text += text
			return true, true
		}
		excerpt.entries = append(excerpt.entries, transcriptEntry{label: "assistant", text: text})
		return true, true
	case "toolcall", "functioncall":
		function, _ := payload["function"].(map[string]any)
		if function == nil {
			function = payload
		}
		arguments := function["arguments"]
		if arguments == nil {
			arguments = function["input"]
		}
		excerpt.entries = append(excerpt.entries, transcriptEntry{label: "tool call " + stringArg(function, "name"), text: compactJSON(arguments)})
	case "toolcallpart":
		if n := len(excerpt.entries); n > 0 && strings.HasPrefix(excerpt.entries[n-1].label, "tool call ") {
			excerpt.entries[n-1].text += stringArg(payload, "arguments_part")
			return false, true
		}
	case "toolresult", "functioncalloutput":
		value := payload["return_value"]
		if value == nil {
			value = payload
		}
		excerpt.add("tool result", cleanText(contentText(value)))
	}
	return false, false
}

func rawTranscript(lines [][]byte) transcriptExcerpt {
	excerpt := transcriptExcerpt{format: "raw lines (format not understood)"}
	for _, line := range lines {
		excerpt.add("raw", string(line))
	}
	return excerpt
}

// cutAt is the largest rune boundary at or below limit.
func cutAt(text string, limit int) int {
	if len(text) <= limit {
		return len(text)
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return limit
}

// clip keeps the first limit bytes at a rune boundary and says what it cut.
func clip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	cut := cutAt(text, limit)
	return text[:cut] + fmt.Sprintf("\n[… %d bytes cut]", len(text)-cut)
}

// redactClip redacts, then clips. Only limit+redactMargin bytes are redacted,
// so a huge tool result costs no more than a short one; the cut count is
// measured against the original text.
func redactClip(text string, limit int) string {
	head := redactSecrets(text[:cutAt(text, limit+redactMargin)])
	if len(head) <= limit && len(text) <= limit+redactMargin {
		return head
	}
	kept := head[:cutAt(head, limit)]
	return kept + fmt.Sprintf("\n[… %d bytes cut]", max(0, len(text)-len(kept)))
}

// renderTranscriptBundle keeps the newest entries that fit
// transcriptBundleLimit together with the header, each redacted and clipped.
func renderTranscriptBundle(engine, nativeID, cwd string, excerpt transcriptExcerpt, now time.Time) []byte {
	var kept []string
	budget := transcriptBundleLimit - transcriptHeaderSpace
	for i := len(excerpt.entries) - 1; i >= 0; i-- {
		entry := excerpt.entries[i]
		limit := transcriptTextLimit
		if entry.label == "raw" || strings.HasPrefix(entry.label, "tool ") {
			limit = transcriptItemLimit
		}
		block := "[" + entry.label + "]\n" + redactClip(entry.text, limit) + "\n\n"
		if len(block) > budget {
			break
		}
		budget -= len(block)
		kept = append(kept, block)
	}
	total, cut := len(excerpt.entries), len(excerpt.entries)-len(kept)
	var b strings.Builder
	b.WriteString("# Fleet Advisor context: transcript of the calling session (redacted excerpt)\n")
	fmt.Fprintf(&b, "engine: %s\nnative_session_id: %s\ncwd: %s\ngenerated_at: %s\nformat: %s\n", engine, nativeID, cwd, now.UTC().Format(time.RFC3339), excerpt.format)
	if cut > 0 {
		fmt.Fprintf(&b, "excerpt: newest %d of %d entries; the %d older entries were cut to stay within %d KB\n", len(kept), total, cut, transcriptBundleLimit>>10)
	} else {
		fmt.Fprintf(&b, "excerpt: all %d entries\n", total)
	}
	if excerpt.partial {
		fmt.Fprintf(&b, "note: only the last %d MiB of the transcript file were read\n", transcriptTailLimit>>20)
	}
	if excerpt.skipped > 0 {
		fmt.Fprintf(&b, "note: %d records were skipped as not recognized conversation\n", excerpt.skipped)
	}
	b.WriteString("omitted: thinking/reasoning, system and meta records, image data; tool calls and results are cut to 2 KB; secrets are redacted\n\n")
	out := []byte(clip(redactSecrets(b.String()), transcriptHeaderSpace-64))
	for i := len(kept) - 1; i >= 0; i-- {
		out = append(out, kept[i]...)
	}
	return out
}
