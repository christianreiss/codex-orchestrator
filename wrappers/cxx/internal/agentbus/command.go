package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"io"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// RunCommand implements the global `cxx agent` surface. Message content is
// accepted only from stdin; flags carry routing metadata, never peer text.
func RunCommand(args []string, stdin io.Reader, stdout, stderr io.Writer, version string) int {
	if len(args) == 0 {
		printHelp(stderr)
		return 2
	}
	switch args[0] {
	case "self", "translate", "mcp", "poll", "message", "status", "doctor", "activity-event", "plan-approved", "watchdog-event", "native-session", "service":
		if clihelp.Requested(args[1:]) {
			printHelp(stdout)
			return 0
		}
	}
	var err error
	switch args[0] {
	case "self":
		err = runSelf(args[1:], stdout)
	case "translate":
		err = runTranslate(args[1:], stdout, stderr)
	case "list", "peers":
		err = runList(args[1:], stdout, stderr)
	case "send":
		err = runSend(args[1:], stdin, stdout, stderr, false)
	case "request":
		err = runSend(args[1:], stdin, stdout, stderr, true)
	case "wait":
		err = runWait(args[1:], stdout, stderr)
	case "reply":
		err = runReply(args[1:], stdin, stdout, stderr)
	case "message":
		err = runMessage(args[1:], stdout)
	case "cancel":
		err = runCancel(args[1:], stdout, stderr)
	case "listen":
		err = runListen(args[1:], stdout, stderr)
	case "poll":
		err = runPoll(args[1:], stdin, stdout, stderr)
	case "activity-event":
		// Telemetry is best effort. Only a confirmed transcript conflict
		// produces a native hook decision.
		_ = reportActivityHook(args[1:], stdin, stdout)
	case "plan-approved":
		// Claude's PostToolUse on ExitPlanMode. Best effort: a missing
		// sentence must never disturb the approved turn.
		_ = reportPlanApproved(stdin, stdout)
	case "account-gate":
		// Holds the hook while the scope's account is switched; it reports
		// nothing and never fails (internal/accountgate).
		useScopeGate()
		accountgate.RunHook(stdin)
	case "watchdog-event":
		err = reportWatchdogEvent(stdin)
	case "native-session":
		err = reportNativeSession(stdin, stdout)
	case "doctor":
		err = runReceiverDoctor(stdout)
	case "status":
		err = runStatus(stdout)
	case "service":
		err = runServiceCommand(args[1:], stdout, stderr)
	case "worker":
		err = runWorkerCommand(args[1:], stdout, stderr, version)
	case "mcp":
		err = runMCPCommand(args[1:], stdin, stdout, stderr)
	case "--help", "-h", "help":
		printHelp(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "cxx agent: unknown command %q\n", args[0])
		printHelp(stderr)
		return 2
	}
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	if errors.Is(err, errKimiStopBlocked) {
		return 2
	}
	if err != nil {
		fmt.Fprintln(stderr, "cxx agent:", err)
		return 1
	}
	return 0
}

func runList(args []string, stdout, stderr io.Writer) error {
	flags := newFlagSet("cxx agent list", stderr)
	engine := flags.String("engine", "", "codex, claude, grok or kimi")
	scope := flags.String("scope", "fleet", "fleet, directory, checkout, project or host")
	limit := flags.Int("limit", 50, "page size (1–50)")
	offset := flags.Int("offset", 0, "page offset")
	host := flags.Int64("host", 0, "host id")
	var fqdns fqdnFlag
	flags.Var(&fqdns, "fqdn", "only agents on this host fqdn (repeatable or comma-separated, up to 50)")
	online := flags.Bool("online", false, "exclude offline addresses")
	_ = flags.Bool("json", true, "raw JSON (the default unless stdout is a terminal)")
	if err := clihelp.Parse(flags, args, stdout); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("unexpected arguments: %s", strings.Join(flags.Args(), " "))
	}
	jsonAsked := false
	flags.Visit(func(f *flag.Flag) { jsonAsked = jsonAsked || f.Name == "json" })
	if *scope == "host" || !insideManagedLifecycle() {
		return runHostList(flags, *engine, *online, stdout, wantsAgentText(stdout, jsonAsked))
	}
	client, err := sessionClientFromEnv(30 * time.Second)
	if err != nil {
		return err
	}
	body := map[string]any{"scope": *scope, "include_offline": !*online, "limit": *limit, "offset": *offset}
	if *engine != "" {
		body["engine"] = *engine
	}
	if *host > 0 {
		body["host_id"] = *host
	}
	if len(fqdns) > 0 {
		body["fqdn"] = []string(fqdns)
	}
	out, err := client.listPeers(context.Background(), body)
	if err != nil {
		return err
	}
	if wantsAgentText(stdout, jsonAsked) {
		writeAgentListText(stdout, out)
		return nil
	}
	return writeJSON(stdout, out)
}

func (c *sessionClient) listPeers(ctx context.Context, body map[string]any) (map[string]any, error) {
	var out map[string]any
	if err := c.post(ctx, "list", body, &out); err != nil {
		return nil, err
	}
	if body["scope"] == "checkout" && out["effective_scope"] == "checkout" {
		// The server cannot see when a previously checked-in linked worktree
		// has been removed. Only present a checkout result for a live root.
		root := stringArg(out, "checkout_root")
		probe, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		if filepath.IsAbs(root) {
			got, err := exec.CommandContext(probe, "git", "-C", root, "rev-parse", "--show-toplevel").Output()
			if err == nil && filepath.Clean(strings.TrimSuffix(string(got), "\n")) == root {
				return out, nil
			}
		}
		return nil, fmt.Errorf("checkout occupancy unknown: cannot verify the checked-in Git root %q; call agent_context_update with the current workspace and repeat agent_list", root)
	}
	return out, nil
}

// fqdnFlag collects --fqdn values; each may also be a comma-separated list.
// Normalization (case, trailing dot) and the 50-name bound are the server's.
type fqdnFlag []string

func (f *fqdnFlag) String() string { return strings.Join(*f, ",") }

func (f *fqdnFlag) Set(value string) error {
	added := 0
	for _, part := range strings.Split(value, ",") {
		if part = strings.TrimSpace(part); part != "" {
			*f = append(*f, part)
			added++
		}
	}
	// An empty value must never silently widen the listing to the whole fleet.
	if added == 0 {
		return errors.New("--fqdn needs a host name")
	}
	return nil
}

// runHostList is the read-only operator inventory: outside a managed
// lifecycle (or with --scope host) it lists only this host's registered agents
// through the signed host config. Fleet routing flags cannot apply to it, so
// they are refused instead of silently dropped.
func runHostList(flags *flag.FlagSet, engine string, online bool, stdout io.Writer, text bool) error {
	var refused []string
	flags.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "host", "fqdn", "limit", "offset":
			refused = append(refused, "--"+f.Name)
		case "scope":
			if f.Value.String() != "host" {
				refused = append(refused, "--scope "+f.Value.String())
			}
		}
	})
	if len(refused) > 0 {
		return errorsUsage("cxx agent list", strings.Join(refused, ", ")+" needs a managed cdx/clx/cgx/ckx lifecycle; outside one the listing is host scope only")
	}
	cfg, err := hostMessagingConfig()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	out, err := listHostWithConfig(ctx, cfg, engine, !online)
	if err != nil {
		return err
	}
	if text {
		writeAgentListText(stdout, out)
		return nil
	}
	return writeJSON(stdout, out)
}

func runSend(args []string, stdin io.Reader, stdout, stderr io.Writer, request bool) error {
	name := "cxx agent send"
	if request {
		name = "cxx agent request"
	}
	flags := newFlagSet(name, stderr)
	to := flags.String("to", "", "target agent address")
	clientID := flags.String("client-message-id", "", "stable UUID for retrying this send")
	timing := flags.String("delivery-timing", "", "immediate or after_turn (default after_turn; informational only)")
	stdinFlag := flags.Bool("stdin", false, "read message body from stdin")
	conversation := flags.String("conversation", "", "existing conversation UUID")
	ttl := flags.Int("ttl-seconds", 0, "queued TTL (60..604800)")
	waitSeconds := flags.Int("wait-seconds", 25, "request wait (0..25 seconds)")
	if err := clihelp.Parse(flags, args, stdout); err != nil {
		return err
	}
	if flags.NArg() != 0 || strings.TrimSpace(*to) == "" {
		return errorsUsage(name, "--to and --stdin are required")
	}
	if *ttl != 0 && (*ttl < 60 || *ttl > 604800) {
		return errorsUsage(name, "--ttl-seconds must be between 60 and 604800")
	}
	if request && (*waitSeconds < 0 || *waitSeconds > 25) {
		return errorsUsage(name, "--wait-seconds must be between 0 and 25")
	}
	content, err := readMessageBody(stdin, *stdinFlag)
	if err != nil {
		return err
	}
	client, err := sessionClientFromEnv(35 * time.Second)
	if err != nil {
		return err
	}
	retryID, err := commandRetryID(*clientID)
	if err != nil {
		return err
	}
	body := map[string]any{
		"to":                strings.TrimSpace(*to),
		"content":           content,
		"client_message_id": retryID,
		"kind":              map[bool]string{false: "message", true: "request"}[request],
	}
	if *conversation != "" {
		body["conversation_id"] = strings.TrimSpace(*conversation)
	}
	if *ttl != 0 {
		body["ttl_seconds"] = *ttl
	}
	if *timing != "" {
		if err := copyDeliveryTiming(map[string]any{"delivery_timing": *timing}, body, request); err != nil {
			return err
		}
	}
	var sent map[string]any
	if err := client.post(context.Background(), "send", body, &sent); err != nil {
		return fmt.Errorf("%w; retry the same command with --client-message-id %s", err, retryID)
	}
	if !request {
		return writeJSON(stdout, sent)
	}
	message, _ := sent["message"].(map[string]any)
	conversationID, _ := message["conversation_id"].(string)
	if conversationID == "" {
		return errorsUsage(name, "server response omitted conversation_id")
	}
	var waited map[string]any
	err = client.post(context.Background(), "wait", map[string]any{
		"conversation_id": conversationID,
		"after":           messageSequence(message),
		"seconds":         *waitSeconds,
	}, &waited)
	result := map[string]any{"sent": sent, "result": waited}
	if err != nil {
		result["wait_error"] = err.Error()
		result["next_action"] = "The request was sent. Use cxx agent wait --conversation " + conversationID + "; do not resend the work."
	}
	return writeJSON(stdout, result)
}

func commandRetryID(value string) (string, error) {
	if value == "" {
		return newUUID(), nil
	}
	if !publicationUUIDPattern.MatchString(value) {
		return "", fmt.Errorf("--client-message-id must be a UUID")
	}
	return value, nil
}

func runWait(args []string, stdout, stderr io.Writer) error {
	flags := newFlagSet("cxx agent wait", stderr)
	conversation := flags.String("conversation", "", "conversation UUID")
	after := flags.Int64("after", 0, "last observed sequence")
	seconds := flags.Int("seconds", 25, "long poll duration")
	if err := clihelp.Parse(flags, args, stdout); err != nil {
		return err
	}
	if *conversation == "" || *seconds < 0 || *seconds > 25 {
		return errorsUsage("cxx agent wait", "--conversation is required and --seconds must be 0..25")
	}
	client, err := sessionClientFromEnv(35 * time.Second)
	if err != nil {
		return err
	}
	var out map[string]any
	if err := client.post(context.Background(), "wait", map[string]any{"conversation_id": *conversation, "after": *after, "seconds": *seconds}, &out); err != nil {
		return err
	}
	return writeJSON(stdout, out)
}

func runReply(args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	flags := newFlagSet("cxx agent reply", stderr)
	messageID := flags.String("message-id", "", "message being answered")
	clientID := flags.String("client-message-id", "", "stable UUID for retrying this reply")
	timing := flags.String("delivery-timing", "", "immediate or after_turn (default after_turn; informational only)")
	stdinFlag := flags.Bool("stdin", false, "read reply from stdin")
	ttl := flags.Int("ttl-seconds", 0, "queued TTL")
	if err := clihelp.Parse(flags, args, stdout); err != nil {
		return err
	}
	if flags.NArg() != 0 || strings.TrimSpace(*messageID) == "" {
		return errorsUsage("cxx agent reply", "--message-id and --stdin are required")
	}
	if *ttl != 0 && (*ttl < 60 || *ttl > 604800) {
		return errorsUsage("cxx agent reply", "--ttl-seconds must be between 60 and 604800")
	}
	content, err := readMessageBody(stdin, *stdinFlag)
	if err != nil {
		return err
	}
	retryID, err := commandRetryID(*clientID)
	if err != nil {
		return err
	}
	body := map[string]any{"message_id": *messageID, "content": content, "client_message_id": retryID}
	if *timing != "" {
		if err := copyDeliveryTiming(map[string]any{"delivery_timing": *timing}, body, false); err != nil {
			return err
		}
	}
	if *ttl != 0 {
		body["ttl_seconds"] = *ttl
	}
	client, err := sessionClientFromEnv(30 * time.Second)
	if err != nil {
		return err
	}
	var out map[string]any
	if err := client.post(context.Background(), "reply", body, &out); err != nil {
		return fmt.Errorf("%w; retry the same command with --client-message-id %s", err, retryID)
	}
	return writeJSON(stdout, out)
}

func runSelf(args []string, stdout io.Writer) error {
	if len(args) != 0 {
		return errorsUsage("cxx agent self", "takes no arguments")
	}
	client, err := sessionClientFromEnv(10 * time.Second)
	if err != nil {
		return err
	}
	var identity map[string]any
	if err := client.post(context.Background(), "self", map[string]any{}, &identity); err != nil {
		return err
	}
	return writeJSON(stdout, identity)
}

func runMessage(args []string, stdout io.Writer) error {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		return errorsUsage("cxx agent message", "one message UUID is required")
	}
	client, err := sessionClientFromEnv(15 * time.Second)
	if err != nil {
		return err
	}
	var out map[string]any
	if err := client.post(context.Background(), "message", map[string]any{"message_id": args[0]}, &out); err != nil {
		return err
	}
	return writeJSON(stdout, out)
}

func runCancel(args []string, stdout, stderr io.Writer) error {
	flags := newFlagSet("cxx agent cancel", stderr)
	conversation := flags.String("conversation", "", "conversation UUID")
	reason := flags.String("reason", "", "short cancellation reason")
	if err := clihelp.Parse(flags, args, stdout); err != nil {
		return err
	}
	if flags.NArg() != 0 || strings.TrimSpace(*conversation) == "" {
		return errorsUsage("cxx agent cancel", "--conversation is required")
	}
	client, err := sessionClientFromEnv(15 * time.Second)
	if err != nil {
		return err
	}
	var out map[string]any
	if err := client.post(context.Background(), "cancel", map[string]any{"conversation_id": *conversation, "reason": emptyToNil(*reason)}, &out); err != nil {
		return err
	}
	return writeJSON(stdout, out)
}

func runListen(args []string, stdout, stderr io.Writer) error {
	flags := newFlagSet("cxx agent listen", stderr)
	seconds := flags.Int("seconds", 25, "how long to wait")
	if err := clihelp.Parse(flags, args, stdout); err != nil {
		return err
	}
	if flags.NArg() != 0 || *seconds < 0 || *seconds > 25 {
		return errorsUsage("cxx agent listen", "--seconds must be between 0 and 25")
	}
	client, err := sessionClientFromEnv(40 * time.Second)
	if err != nil {
		return err
	}
	ctx := context.Background()
	var ignored map[string]any
	if err := client.post(ctx, "bind", map[string]any{
		"receive_capable": true, "adapter_protocol": "cxx-agent-listen-v1", "adapter_capabilities": agentportal.ListenCapabilities(),
	}, &ignored); err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Code == "receiver_owned" {
			// The manual path is the fallback for a dead automatic receiver. This
			// refusal means that receiver is attached again: say so plainly, so a
			// model that followed the receiver_unavailable advice goes back.
			return errors.New("automatic receiver is active for this session (receiver_owned); nothing to read manually. Use agent_listen in the model session: queued messages arrive through the automatic receiver")
		}
		return err
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		var discarded map[string]any
		_ = client.post(closeCtx, "bind", map[string]any{"receive_capable": false}, &discarded)
	}()
	claimID := newUUID()
	var claimed struct {
		Delivery map[string]any `json:"delivery"`
	}
	if err := client.post(ctx, "deliveries/claim", map[string]any{"claim_id": claimID, "wait_seconds": *seconds, "informational_only": true}, &claimed); err != nil {
		return err
	}
	if claimed.Delivery == nil {
		return writeJSON(stdout, map[string]any{"message": nil, "timed_out": true})
	}
	messageID := stringArg(claimed.Delivery, "message_id")
	var acked map[string]any
	if err := client.post(ctx, "deliveries/"+messageID+"/ack", map[string]any{"claim_id": claimID, "outcome": "completed"}, &acked); err != nil {
		return fmt.Errorf("message read but delivery completion is uncertain: %w", err)
	}
	return writeJSON(stdout, claimed.Delivery)
}

func runStatus(stdout io.Writer) error {
	status := map[string]any{"session_available": false}
	if client, err := sessionClientFromEnv(5 * time.Second); err == nil {
		status["session_available"] = true
		status["session_id"] = client.id
	} else {
		// Local only: status stays cheap and never calls the server.
		_, err := hostMessagingConfig()
		status["host_config_available"] = err == nil
		status["hint"] = "not inside a managed cdx/clx/cgx lifecycle; " + hostInventoryHint
	}
	service, _ := serviceStatus()
	status["service"] = service
	return writeJSON(stdout, status)
}

func runWorkerCommand(args []string, stdout, stderr io.Writer, version string) error {
	flags := newFlagSet("cxx agent worker", stderr)
	foreground := flags.Bool("foreground", false, "run the relay in this process")
	if err := clihelp.Parse(flags, args, stdout); err != nil {
		return err
	}
	if !*foreground || flags.NArg() != 0 {
		return errorsUsage("cxx agent worker", "--foreground is required")
	}
	return RunWorker(context.Background(), version, stdout, stderr)
}

func newFlagSet(name string, stderr io.Writer) *flag.FlagSet {
	flags := flag.NewFlagSet(name, flag.ContinueOnError)
	flags.SetOutput(stderr)
	return flags
}

func errorsUsage(command, text string) error {
	return fmt.Errorf("%s: %s", command, text)
}

func messageSequence(message map[string]any) int64 {
	switch value := message["sequence"].(type) {
	case float64:
		return int64(value)
	case json.Number:
		parsed, _ := value.Int64()
		return parsed
	case string:
		parsed, _ := strconv.ParseInt(value, 10, 64)
		return parsed
	default:
		return 0
	}
}

func emptyToNil(value string) any {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	return strings.TrimSpace(value)
}

func printHelp(w io.Writer) {
	fmt.Fprintln(w, "  cxx agent translate <name|uuid> [--json]  German launch name ↔ agent UUID")
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  cxx agent self  (current managed session identity as JSON)")
	fmt.Fprintln(w, "  cxx agent list [--scope fleet|directory|checkout|project] [--engine codex|claude|grok|kimi] [--online] [--limit 50] [--offset 0]")
	fmt.Fprintln(w, "  cxx agent list --scope host [--engine codex|claude|grok|kimi] [--online]  (default outside a lifecycle; read-only, this host only)")
	fmt.Fprintln(w, "  cxx agent send --to agent:<id> --stdin [--conversation <id>] [--client-message-id <uuid>]")
	fmt.Fprintln(w, "  cxx agent request --to agent:<id> --stdin [--wait-seconds 25] [--client-message-id <uuid>]")
	fmt.Fprintln(w, "  cxx agent wait --conversation <id> [--after <sequence>] [--seconds 25]")
	fmt.Fprintln(w, "  cxx agent reply --message-id <id> --stdin [--client-message-id <uuid>]")
	fmt.Fprintln(w, "  cxx agent message <id>")
	fmt.Fprintln(w, "  cxx agent cancel --conversation <id>")
	fmt.Fprintln(w, "  cxx agent listen [--seconds 25] (informational messages only; work uses native MCP)")
	fmt.Fprintln(w, "  cxx agent poll [--hook Stop|UserPromptSubmit] [--dialect claude|kimi]")
	fmt.Fprintln(w, "  cxx agent status")
	fmt.Fprintln(w, "  cxx agent service install|remove|start|stop|restart|status")
	fmt.Fprintln(w, "  cxx agent worker --foreground")
	fmt.Fprintln(w, "  cxx agent mcp [--auto]")
}
