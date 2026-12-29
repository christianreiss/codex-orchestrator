package agentbus

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeprocess"
)

// headlessGrace lets the inner wrapper's own ten-second native shutdown finish
// before the whole group is killed.
var headlessGrace = 2 * nativeprocess.Grace

// headlessTurnEnv tells the wrapper's own hooks inside the native process that
// this turn is headless: its last message is the answer its caller stores.
const headlessTurnEnv = "CXX_AGENT_HEADLESS_TURN"

// headlessRun is one native turn without a terminal. The worker, the host
// daemon and the planned reboot start every engine through it; what differs
// between engines is in headlessEngines.
type headlessRun struct {
	Engine         string
	Upstream       string // native session to resume; empty starts a new one
	Model          string
	PermissionMode string
	Effort         string // session-pinned reasoning effort; empty passes none
	Prompt         string
	Dir            string
	Executable     string
	// Env names the caller's own lifecycle for the child.
	Env []string
	// Stdout, if set, also receives the native output. Stderr is dropped
	// unless the caller keeps a log.
	Stdout, Stderr io.Writer
	// BeforeStart runs once nothing but the start itself is left. Its error
	// prevents the start.
	BeforeStart func() error
}

type headlessResult struct {
	Started  bool
	Reply    string
	NativeID string
	// Failure is what the engine reported, or a launch refused over a usage
	// limit; it is set only without a reply.
	Failure nativeFailure
	// ExitCode is -1 unless the process ended by itself with a status.
	ExitCode int
	// Startup is the wrapper's own record of a start that did not get through.
	Startup string
	// EngineErrors are the error events the engine printed on stdout, reduced
	// to the fields it fills itself (nativeErrorEvents); set only without a
	// reply. They are for the operator's log, never for the caller.
	EngineErrors []map[string]any
	// Err is a refusal before the start, a failed start, or a failed exit.
	Err error
}

// run starts the native process and waits for it. Ending ctx stops its whole
// process group: the wrapper inside gets the time to finish its own bounded
// shutdown before the rest is killed.
func (h headlessRun) run(ctx context.Context) headlessResult {
	result := headlessResult{ExitCode: -1}
	fail := func(err error) headlessResult { result.Err = err; return result }
	engine, ok := headlessEngines[h.Engine]
	if !ok {
		return fail(errors.New("unknown engine"))
	}
	if err := validateHeadlessPermissionMode(h.Engine, h.PermissionMode); err != nil {
		return fail(err)
	}
	if h.Upstream != "" {
		// Fenced first: a session housekeeping has set aside is not missing.
		// Unproven absence is the engine's to decide: resuming an unknown
		// session fails there, it never starts a new one.
		release, err := holdNativeResume(ctx, h.Engine, h.Upstream)
		defer release()
		if err != nil && !errors.Is(err, errNativeTranscriptUnproven) {
			return fail(err)
		}
	}
	args := nativeArgsWithPermissionMode(h.Engine, h.Upstream, h.Model, h.PermissionMode, h.Effort)
	var stdin io.Reader
	switch engine.prompt {
	case promptOnStdin:
		stdin = strings.NewReader(h.Prompt)
	case promptInFile:
		path, err := writePromptFile(h.Prompt)
		if err != nil {
			return fail(err)
		}
		defer os.Remove(path)
		args = append(args, "--prompt-file", path)
	case promptOnKimiStdin:
		if err := checkKimiPrompt(ctx, h.Prompt); err != nil {
			return fail(err)
		}
		// ckx turns this into an argument for a Kimi older than 2.11.0.
		stdin = strings.NewReader(h.Prompt)
		args = append(args, "-p", "--stdin")
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(runCtx, h.Executable, args...)
	supervisor := nativeprocess.PrepareWithGrace(runCtx, cmd, true, headlessGrace)
	defer supervisor.Close()
	cmd.Dir, cmd.Stdin, cmd.Stderr = h.Dir, stdin, h.Stderr
	var output tailBuffer
	output.limit = workerOutputLimit
	cmd.Stdout = &output
	if h.Stdout != nil {
		cmd.Stdout = io.MultiWriter(h.Stdout, &output)
	}
	startupFile, _ := os.CreateTemp("", "cxx-native-startup-*.json")
	startupPath := ""
	if startupFile != nil {
		startupPath = startupFile.Name()
		defer os.Remove(startupPath)
		defer startupFile.Close()
	}
	cmd.Env = append(os.Environ(),
		agentportal.StartupFailureEnv+"="+startupPath,
		// A headless child must not start host upkeep: it would run inside its
		// parent's own service, whose reinstall restarts that service and kills
		// this turn with it (feedback 4ecdca3a).
		"CXX_BACKGROUND_MAINTENANCE=0",
		headlessTurnEnv+"=1",
	)
	cmd.Env = append(cmd.Env, headlessEffortEnv(h.Engine, h.Effort)...)
	cmd.Env = append(cmd.Env, h.Env...)
	if h.BeforeStart != nil {
		if err := h.BeforeStart(); err != nil {
			return fail(err)
		}
	}
	if err := startNativeCommand(cmd); err != nil {
		return fail(err)
	}
	result.Started = true
	waitErr := cmd.Wait()
	supervisor.Close()
	if errors.Is(waitErr, exec.ErrWaitDelay) && runCtx.Err() == nil {
		// The engine ended well; something it left behind kept the output open.
		waitErr = nil
	}
	if cmd.ProcessState != nil {
		result.ExitCode = cmd.ProcessState.ExitCode()
	}
	result.Reply, result.NativeID = engine.parse(output.Bytes())
	var startup agentportal.StartupFailure
	if waitErr != nil {
		result.Reply = ""
		result.Err = fmt.Errorf("native %s exited unsuccessfully", h.Engine)
		if startupFile != nil {
			startup = agentportal.ReadStartupFailure(startupFile)
			if result.Startup = startup.String(); result.Startup != "" {
				result.Err = fmt.Errorf("native %s exited unsuccessfully: %s", h.Engine, result.Startup)
			}
		}
	}
	if h.Upstream != "" && result.NativeID != "" && !strings.EqualFold(result.NativeID, h.Upstream) {
		// Asked to resume one session, the engine answered from another: it
		// started a new conversation without the history. That is a fresh
		// start, which needs the operator; the new id is never reported.
		result.Err = fmt.Errorf("native %s answered as session %s instead of resuming %s: %w", h.Engine, result.NativeID, h.Upstream, errNativeSessionChanged)
		result.Reply, result.NativeID = "", ""
	}
	if strings.TrimSpace(result.Reply) == "" {
		result.Failure = readNativeFailure(h.Engine, output.Bytes(), time.Now())
		result.EngineErrors = nativeErrorEvents(h.Engine, output.Bytes())
	}
	if startup.UsageLimited() {
		// The engine never started, so this is all there is to know.
		result.Failure = nativeFailure{Capacity: true, RetryNotBefore: startup.RetryNotBefore}
	}
	return result
}

// writePromptFile keeps the prompt out of the process list. CreateTemp makes
// the file private to this user.
func writePromptFile(prompt string) (string, error) {
	file, err := os.CreateTemp("", "cxx-headless-prompt-*.txt")
	if err != nil {
		return "", err
	}
	_, err = file.WriteString(prompt)
	if err = errors.Join(err, file.Close()); err != nil {
		_ = os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}
