package secretstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
)

const execUsage = "cxx secret exec --env NAME=SLUG [--env NAME=SLUG]... [--overwrite-env] [--engine codex|claude|grok|kimi] -- COMMAND [ARGS...]\n" +
	"Reads each SLUG through MCP secret_get and replaces this process with COMMAND, with NAME set to the value in its\n" +
	"environment only: nothing is printed, written to a file or put on a command line, and no shell is involved.\n" +
	"COMMAND keeps the rest of the environment, the standard streams and this process ID, so its exit status and\n" +
	"signals are its own. A secret is one value; a dot is part of the slug, not a field selector.\n" +
	"A NAME that is already set is refused unless --overwrite-env is given. Any failure stops before COMMAND starts.\n" +
	"Exit status: COMMAND's own, or 125 when nothing was started, 126 when COMMAND cannot be executed, 127 when it is not found."

// Exit statuses for failures of the wrapper itself, as env(1) and timeout(1)
// use them, so a caller can tell them from the command's own status.
const (
	exitNotStarted    = 125
	exitNotExecutable = 126
	exitNotFound      = 127
)

// getReplyLimit bounds a secret_get reply. A 1 MiB value is JSON-escaped twice
// (tool text inside the JSON-RPC envelope), which can grow a control character
// to seven bytes.
const getReplyLimit = 16 << 20

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// Seams for tests. replaceProcess never returns on success.
var (
	replaceProcess = syscall.Exec
	connectFleet   = connect
)

type binding struct{ name, slug string }

type execOptions struct {
	bindings  []binding
	overwrite bool
	engine    string
	command   []string
}

func parseExec(args []string, engine string) (execOptions, error) {
	o := execOptions{engine: engine}
	seen := map[string]bool{}
	i := 0
	for ; i < len(args); i++ {
		flag := args[i]
		if flag == "--" {
			break
		}
		switch flag {
		case "--overwrite-env":
			o.overwrite = true
			continue
		case "--env", "--engine":
		default:
			return o, fmt.Errorf("unexpected secret exec argument %q before --\n%s", flag, execUsage)
		}
		i++
		if i >= len(args) || args[i] == "--" {
			return o, fmt.Errorf("%s requires a value", flag)
		}
		if flag == "--engine" {
			o.engine = args[i]
			continue
		}
		name, slug, ok := strings.Cut(args[i], "=")
		if !ok || !envName.MatchString(name) {
			return o, fmt.Errorf("--env takes NAME=SLUG, with NAME made of letters, digits and underscores and not starting with a digit")
		}
		if strings.TrimSpace(slug) == "" {
			return o, fmt.Errorf("--env %s= names no secret slug", name)
		}
		if seen[name] {
			return o, fmt.Errorf("--env names %s twice", name)
		}
		seen[name] = true
		o.bindings = append(o.bindings, binding{name, strings.TrimSpace(slug)})
	}
	if i >= len(args) {
		return o, fmt.Errorf("secret exec needs -- before the command\n%s", execUsage)
	}
	o.command = args[i+1:]
	if len(o.command) == 0 || o.command[0] == "" {
		return o, fmt.Errorf("secret exec needs a command after --\n%s", execUsage)
	}
	if len(o.bindings) == 0 {
		return o, fmt.Errorf("secret exec needs at least one --env NAME=SLUG")
	}
	var err error
	o.engine, err = resolveEngine(o.engine)
	return o, err
}

// alreadySet names the bindings whose variable exists in environ, including
// one that is set but empty.
func alreadySet(bindings []binding, environ []string) []string {
	present := map[string]bool{}
	for _, entry := range environ {
		name, _, _ := strings.Cut(entry, "=")
		present[name] = true
	}
	var names []string
	for _, b := range bindings {
		if present[b.name] {
			names = append(names, b.name)
		}
	}
	return names
}

// get reads one secret. A reply that is not understood may still carry the
// value, so no error here ever quotes reply text: only fixed wording and the
// server's structured error code and message.
func get(ctx context.Context, httpClient *http.Client, base, key, engine, slug string, until time.Time) (string, error) {
	fail := func(format string, a ...any) (string, error) {
		return "", fmt.Errorf("secret %q was not read: %s", slug, fmt.Sprintf(format, a...))
	}
	body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": "secret-get", "method": "tools/call", "params": map[string]any{"name": "secret_get", "arguments": map[string]any{"slug": slug}}})
	if err != nil {
		return fail("the request could not be encoded")
	}
	req, err := newRequest(ctx, base, key, engine, body)
	if err != nil {
		return fail("the request could not be built: %v", err)
	}
	// A read may be repeated even when the outcome of the first is unknown.
	resp, refused, err := do(httpClient, req, until, false)
	if err != nil {
		// A *url.Error names the method and URL; no reply has been read yet.
		return fail("%s", redact(err.Error(), nil))
	}
	if refused != nil {
		return fail("%s", redact(refused.Error(), nil))
	}
	defer resp.Body.Close()
	var reply rpcReply
	// A reply cut off at the limit fails to decode; it is never used in part.
	if err = json.NewDecoder(io.LimitReader(resp.Body, getReplyLimit)).Decode(&reply); err != nil {
		return fail("the reply is incomplete or not JSON")
	}
	if reply.ID != "secret-get" {
		return fail("the reply answers a different request")
	}
	if reply.Error != nil {
		return fail("%s", redact(reply.Error.Message, nil))
	}
	text := reply.text()
	if reply.Result.IsError {
		diagnostic, ok := structuredToolError(text)
		if !ok {
			return fail("the server refused without a structured diagnostic")
		}
		return fail("%s", redact(diagnostic, nil))
	}
	var payload struct {
		Slug  string  `json:"slug"`
		Value *string `json:"value"`
	}
	if json.Unmarshal([]byte(text), &payload) != nil || payload.Value == nil || *payload.Value == "" || !strings.EqualFold(payload.Slug, slug) {
		return fail("the reply does not carry a value for that slug")
	}
	return *payload.Value, nil
}

// buildEnv returns environ with every binding set exactly once. syscall.Exec
// does not deduplicate, so an overwritten variable's old entries are dropped.
func buildEnv(environ []string, bindings []binding, values map[string]string) ([]string, error) {
	replaced := map[string]bool{}
	for _, b := range bindings {
		replaced[b.name] = true
	}
	env := make([]string, 0, len(environ)+len(bindings))
	for _, entry := range environ {
		if name, _, _ := strings.Cut(entry, "="); !replaced[name] {
			env = append(env, entry)
		}
	}
	for _, b := range bindings {
		value := values[b.slug]
		if strings.IndexByte(value, 0) >= 0 {
			return nil, fmt.Errorf("secret %q contains a NUL byte, which an environment variable cannot hold; %s was not set", b.slug, b.name)
		}
		env = append(env, b.name+"="+value)
	}
	return env, nil
}

// resolveCommand finds the executable before any secret is read, so a typo
// costs no audited read.
func resolveCommand(name string) (string, int, error) {
	path, err := exec.LookPath(name)
	if err == nil {
		return path, 0, nil
	}
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist) {
		return "", exitNotFound, err
	}
	return "", exitNotExecutable, err
}

func execCommand(args []string, engine string, stdout, stderr io.Writer) int {
	if len(args) > 0 && (args[0] == "--help" || args[0] == "-h" || args[0] == "help") {
		io.WriteString(stdout, execUsage+"\n")
		return 0
	}
	fail := func(code int, err error) int {
		fmt.Fprintln(stderr, "cxx secret exec:", err)
		return code
	}
	o, err := parseExec(args, engine)
	if err != nil {
		return fail(exitNotStarted, err)
	}
	if runtime.GOOS == "windows" {
		return fail(exitNotStarted, errors.New("not supported on Windows, which cannot replace a process"))
	}
	path, code, err := resolveCommand(o.command[0])
	if err != nil {
		return fail(code, err)
	}
	environ := os.Environ()
	if set := alreadySet(o.bindings, environ); len(set) > 0 && !o.overwrite {
		return fail(exitNotStarted, fmt.Errorf("%s is already set in the environment; pass --overwrite-env to replace it. Nothing was read or started", strings.Join(set, ", ")))
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	client, base, key, err := connectFleet(ctx, o.engine)
	if err != nil {
		return fail(exitNotStarted, err)
	}
	// Every secret is read before the command exists: a failure on any of them
	// starts nothing, so the command never runs with part of its environment.
	// One time limit covers all of them, so waiting out a restart stays short.
	until := time.Now().Add(retryBudget)
	values := map[string]string{}
	var known [][]byte
	for _, b := range o.bindings {
		if _, done := values[b.slug]; done {
			continue
		}
		value, getErr := get(ctx, client, base, key, o.engine, b.slug, until)
		if getErr != nil {
			return fail(exitNotStarted, fmt.Errorf("%s; the command was not started", redactAll(getErr.Error(), known)))
		}
		values[b.slug] = value
		known = append(known, []byte(value))
	}
	env, err := buildEnv(environ, o.bindings, values)
	if err != nil {
		return fail(exitNotStarted, err)
	}
	// Hand SIGINT back before the command inherits this process.
	stop()
	err = replaceProcess(path, o.command, env)
	if err == nil {
		return 0 // Only a test seam returns here; a real exec does not return.
	}
	if errors.Is(err, syscall.E2BIG) {
		largest := o.bindings[0]
		for _, b := range o.bindings {
			if len(values[b.slug]) > len(values[largest.slug]) {
				largest = b
			}
		}
		return fail(exitNotExecutable, fmt.Errorf("the environment is too large for %s to start (largest: %s, %d bytes; Linux caps one variable at 128 KiB)", o.command[0], largest.name, len(values[largest.slug])))
	}
	return fail(exitNotExecutable, fmt.Errorf("%s could not be executed: %s", o.command[0], redactAll(fmt.Sprint(err), known)))
}

// structuredToolError returns the server's error code and message, and false
// when the text is anything else.
func structuredToolError(text string) (string, bool) {
	var wrapped struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(text), &wrapped) != nil || wrapped.Error.Message == "" {
		return "", false
	}
	if wrapped.Error.Code != "" {
		return wrapped.Error.Code + ": " + wrapped.Error.Message, true
	}
	return wrapped.Error.Message, true
}

func redactAll(message string, values [][]byte) string {
	for _, value := range values {
		message = redact(message, value)
	}
	return redact(message, nil)
}
