package agentbus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativewriter"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rebootresume"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
)

var requestRebootAdapter = requestReboot
var rebootContinuationCall = rebootHostCall

var rebootExecutables = "/usr/local/libexec/cxx-reboot-resume"

func rebootExecutable(id string) string {
	return filepath.Join(rebootExecutables, id, "cxx")
}

// dropRebootExecutables removes the frozen binaries of finished jobs. A
// process the continuation left running keeps its copy until a later job ends.
// The caller holds the journal lock.
func dropRebootExecutables(j rebootresume.Journal) error {
	records, err := j.List()
	if err != nil {
		return err
	}
	running, _ := filepath.Glob("/proc/[0-9]*/exe")
	inUse := func(dir string) bool {
		for _, link := range running {
			exe, err := os.Readlink(link)
			if err == nil && strings.HasPrefix(exe, dir+string(filepath.Separator)) && link != fmt.Sprintf("/proc/%d/exe", os.Getpid()) {
				return true
			}
		}
		return false
	}
	var failures []error
	for _, r := range records {
		if r.State != "disarmed" && r.State != "finished" && r.State != "failed" && r.State != "expired" {
			continue
		}
		if dir := filepath.Dir(rebootExecutable(r.ID)); !inUse(dir) {
			failures = append(failures, os.RemoveAll(dir))
		}
	}
	return errors.Join(failures...)
}

// stageReboot freezes this binary for a new request and stages the job. The
// caller holds the journal lock. A request the journal refuses (another job
// pending, the session's reboot used, a cron file in the way) leaves no
// frozen copy behind: without a record nothing would ever remove it.
func stageReboot(j rebootresume.Journal, r *rebootresume.Record) (err error) {
	if _, err := j.Read(r.ID); err == nil {
		return j.Stage(r)
	}
	// Freeze this version in a root-owned executable, independent of subsequent
	// per-user wrapper updates. Atomic rename keeps an existing job intact.
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if exe == r.Executable {
		return j.Stage(r)
	}
	defer func() {
		if err == nil {
			return
		}
		if _, readErr := j.Read(r.ID); errors.Is(readErr, fs.ErrNotExist) {
			err = errors.Join(err, os.RemoveAll(filepath.Dir(r.Executable)))
		}
	}()
	if err = os.MkdirAll(filepath.Dir(r.Executable), 0755); err != nil {
		return err
	}
	b, err := os.ReadFile(exe)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(r.Executable), ".cxx-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if _, err = tmp.Write(b); err != nil {
		return err
	}
	if err = tmp.Chmod(0755); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = os.Rename(tmp.Name(), r.Executable); err != nil {
		return err
	}
	// The resumed user cannot repair this root-owned layout. Freeze the
	// relative persona aliases too, before normal peer reconciliation runs.
	if _, err = layout.EnsureAliases(context.Background(), r.Executable, []string{"codex", "claude", "grok", "kimi"}); err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(r.Executable))
	if err != nil {
		return err
	}
	err = directory.Sync()
	directory.Close()
	if err != nil {
		return err
	}
	return j.Stage(r)
}

func rebootBootID() (string, error) {
	b, e := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(b)), e
}

func RunRebootCommand(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if err := runRebootCommand(args, stdin, stdout, stderr); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		fmt.Fprintln(stderr, "cxx reboot:", err)
		return 1
	}
	return 0
}
func runRebootCommand(args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) > 0 && (args[0] == "help" || args[0] == "--help" || args[0] == "-h") {
		fmt.Fprintln(stdout, "cxx reboot --request-id UUID --reason TEXT --stdin\ncxx reboot status [--id UUID]\ncxx reboot disarm --id UUID\nLinux, root or passwordless sudo. One job per host; consumed sessions cannot rearm. No automatic retry after native startup.")
		return nil
	}
	if runtime.GOOS != "linux" {
		return errors.New("planned reboot requires Linux")
	}
	if len(args) > 0 && strings.HasPrefix(args[0], "_") {
		return rebootInternal(args, stdin, stdout, stderr)
	}
	if len(args) > 0 && (args[0] == "status" || args[0] == "disarm") {
		f := newFlagSet("cxx reboot "+args[0], stderr)
		id := f.String("id", "", "request UUID")
		if err := clihelp.Parse(f, args[1:], stdout); err != nil {
			return err
		}
		if f.NArg() != 0 {
			return errors.New("unexpected positional arguments")
		}
		if args[0] == "disarm" && *id == "" {
			return errors.New("disarm requires --id")
		}
		_, err := rebootRoot(context.Background(), "_"+args[0], *id, nil, stdout, stderr)
		if err == nil && args[0] == "disarm" {
			err = rebootHostCall(context.Background(), "", "disarm", map[string]any{"request_id": *id}, nil)
		}
		return err
	}
	f := newFlagSet("cxx reboot", stderr)
	id := f.String("request-id", "", "stable request UUID")
	reason := f.String("reason", "", "reason")
	fromStdin := f.Bool("stdin", false, "read continuation")
	if err := clihelp.Parse(f, args, stdout); err != nil {
		return err
	}
	if f.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	continuation, err := readMessageBody(stdin, *fromStdin)
	if err != nil {
		return err
	}
	client, err := sessionClientFromEnv(30 * time.Second)
	if err != nil {
		return err
	}
	out, err := requestReboot(context.Background(), client, map[string]any{"request_id": *id, "reason": *reason, "continuation": continuation}, stderr)
	if err != nil {
		return err
	}
	return writeJSON(stdout, out)
}

func requestReboot(ctx context.Context, client *sessionClient, args map[string]any, stderr io.Writer) (map[string]any, error) {
	if runtime.GOOS != "linux" {
		return nil, errors.New("planned reboot requires Linux")
	}
	boot, err := rebootBootID()
	if err != nil {
		return nil, err
	}
	// Check elevation and cron before reserving anything at the server.
	if _, err = rebootRoot(ctx, "_check", "", nil, io.Discard, stderr); err != nil {
		return nil, err
	}
	body := map[string]any{"request_id": stringArg(args, "request_id"), "reason": stringArg(args, "reason"), "continuation": stringArg(args, "continuation"), "boot_id": boot}
	var r rebootresume.Record
	if err = client.post(ctx, "reboot/prepare", body, &r); err != nil {
		return nil, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	r.UID, r.GID, r.Home = uint32(os.Getuid()), uint32(os.Getgid()), home
	r.Executable = rebootExecutable(r.ID)
	cleanup := func(cause error) error {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, localErr := rebootRoot(cleanupCtx, "_disarm", r.ID, nil, io.Discard, stderr)
		remoteErr := client.post(cleanupCtx, "reboot/disarm", map[string]any{"request_id": r.ID}, nil)
		return errors.Join(cause, localErr, remoteErr)
	}
	r.Environment, err = rebootEnvironment(r.Engine)
	if err != nil {
		return nil, cleanup(err)
	}
	raw, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	if _, err = rebootRoot(ctx, "_stage", r.ID, raw, io.Discard, stderr); err != nil {
		return nil, cleanup(err)
	}
	var out map[string]any
	if err = client.post(ctx, "reboot/arm", map[string]any{"request_id": r.ID}, &out); err != nil {
		return nil, cleanup(err)
	}
	if _, err = rebootRoot(ctx, "_issue", r.ID, nil, io.Discard, stderr); err != nil {
		return nil, err
	}
	return out, nil
}

func rebootEnvironment(engine string) ([]string, error) {
	var env []string
	// Exclude bridge tokens, provider credentials and old receiver sockets.
	// Normal signed-config/auth setup runs anew after the reboot.
	for _, key := range []string{"PATH", "LANG", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH", "KIMI_CODE_HOME"} {
		v, ok := os.LookupEnv(key)
		if key == "KIMI_CODE_HOME" && engine == "kimi" {
			v, ok = os.LookupEnv("CXX_KIMI_BASE_HOME")
			if !ok || !filepath.IsAbs(v) {
				return nil, errors.New("durable Kimi home unavailable; start a current managed wrapper before requesting reboot")
			}
		}
		if key == "GROK_HOME" && engine == "grok" {
			v, ok = os.LookupEnv("CXX_GROK_BASE_HOME")
			if !ok || !filepath.IsAbs(v) {
				return nil, errors.New("durable Grok home unavailable; start a current managed wrapper before requesting reboot")
			}
		}
		if ok {
			env = append(env, key+"="+v)
		}
	}
	return env, nil
}

func rebootRoot(ctx context.Context, action, id string, body []byte, stdout, stderr io.Writer) ([]byte, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	argv := []string{"reboot", action}
	if id != "" {
		argv = append(argv, "--id", id)
	}
	if os.Geteuid() != 0 {
		argv = append([]string{"-n", "--", exe}, argv...)
		exe = "sudo"
	}
	cmd := exec.CommandContext(ctx, exe, argv...)
	cmd.Stdin = bytes.NewReader(body)
	var output bytes.Buffer
	cmd.Stdout = io.MultiWriter(stdout, &output)
	cmd.Stderr = stderr
	err = cmd.Run()
	return output.Bytes(), err
}

func rebootInternal(args []string, stdin io.Reader, stdout, stderr io.Writer) (resultErr error) {
	if args[0] == "_transport" {
		return json.NewEncoder(stdout).Encode(rebootTransport())
	}
	if args[0] == "_interactive" {
		if len(args) != 2 {
			return errors.New("interactive resume requires a private handoff path")
		}
		return runRebootInteractive(args[1])
	}
	if args[0] == "_resume" {
		var r rebootresume.Record
		if err := json.NewDecoder(io.LimitReader(stdin, 65536)).Decode(&r); err != nil {
			return err
		}
		return resumeAfterReboot(r, stdout, stderr)
	}
	if os.Geteuid() != 0 {
		return errors.New("root helper requires root or passwordless sudo")
	}
	if args[0] == "_check" {
		if _, err := exec.LookPath("systemctl"); err != nil {
			return err
		}
		if err := exec.Command("systemctl", "is-active", "--quiet", "cron.service").Run(); err != nil {
			if e := exec.Command("systemctl", "is-active", "--quiet", "crond.service").Run(); e != nil {
				return errors.New("an active cron/crond service is required")
			}
		}
		return nil
	}
	f := newFlagSet("cxx reboot internal", stderr)
	id := f.String("id", "", "request UUID")
	if err := clihelp.Parse(f, args[1:], stdout); err != nil {
		return err
	}
	if f.NArg() != 0 {
		return errors.New("unexpected arguments")
	}
	j := rebootresume.System()
	lock, err := j.Lock()
	if err != nil {
		return err
	}
	defer lock.Release()
	switch args[0] {
	case "_status":
		if *id != "" {
			r, err := j.Read(*id)
			if err != nil {
				return err
			}
			return json.NewEncoder(stdout).Encode(r)
		}
		records, err := j.List()
		if err != nil {
			return err
		}
		return json.NewEncoder(stdout).Encode(records)
	case "_stage":
		var r rebootresume.Record
		if err := json.NewDecoder(io.LimitReader(stdin, 65536)).Decode(&r); err != nil {
			return err
		}
		if r.ID != *id {
			return errors.New("request ID mismatch")
		}
		if err := r.Validate(); err != nil {
			return err
		}
		if r.Executable != rebootExecutable(r.ID) {
			return errors.New("unexpected frozen executable path")
		}
		return stageReboot(j, &r)
	case "_disarm":
		r, err := j.Read(*id)
		if err != nil {
			return err
		}
		if r.State == "disarmed" {
			return j.RemoveCron(r)
		}
		if r.State != "prepared" && r.State != "armed" {
			return errors.New("only an unconsumed job can be disarmed")
		}
		r.State = "disarmed"
		if err = j.Save(r); err != nil {
			return err
		}
		return errors.Join(j.RemoveCron(r), dropRebootExecutables(j))
	case "_issue":
		r, err := j.Read(*id)
		if err != nil {
			return err
		}
		if r.State == "armed" {
			if r.Error != "" {
				return errors.New(r.Error)
			}
			return nil
		}
		if r.State != "prepared" {
			return errors.New("job is not prepared")
		}
		boot, err := rebootBootID()
		if err != nil {
			return err
		}
		if boot != r.BootID {
			return errors.New("host already rebooted")
		}
		r.State = "armed"
		if err = j.Save(r); err != nil {
			return err
		}
		// Persist issuance BEFORE calling systemctl. A failed/ambiguous command is
		// not repeated by a retry of the request.
		err = exec.Command("systemctl", "reboot", "--no-block").Run()
		if err != nil {
			r.Error = "reboot command failed; inspect host before manual intervention"
			_ = j.Save(r)
		}
		return err
	case "_boot":
		boot, err := rebootBootID()
		if err != nil {
			return err
		}
		r, err := j.Consume(*id, boot)
		if err != nil || r == nil {
			// A handoff that expired, or a boot before it was armed, ends
			// here; its frozen copy goes with it.
			return errors.Join(err, dropRebootExecutables(j))
		}
		r.State = "running"
		if err = j.Save(r); err != nil {
			return err
		}
		// Never keep the host lock throughout model execution. The consumed journal
		// and server binding fence additional attempts, and status stays available.
		if err = lock.Release(); err != nil {
			return err
		}
		defer func() {
			r.State = "finished"
			if resultErr != nil {
				r.State, r.Error = "failed", resultErr.Error()
			}
			lease, e := j.Lock()
			if e != nil {
				resultErr = errors.Join(resultErr, e)
				return
			}
			defer lease.Release()
			resultErr = errors.Join(resultErr, j.Save(r), dropRebootExecutables(j))
		}()
		cmd := exec.Command(r.Executable, "reboot", "_resume")
		cmd.Dir = r.Cwd
		cmd.Env = append([]string{"HOME=" + r.Home}, r.Environment...)
		u, err := user.LookupId(strconv.FormatUint(uint64(r.UID), 10))
		if err != nil {
			return err
		}
		groups, err := u.GroupIds()
		if err != nil {
			return err
		}
		gids := []uint32{}
		for _, g := range groups {
			n, e := strconv.ParseUint(g, 10, 32)
			if e != nil {
				return e
			}
			gids = append(gids, uint32(n))
		}
		cmd.Env = append(cmd.Env, "USER="+u.Username, "LOGNAME="+u.Username)
		attr, err := rebootCredentialAttr(r.UID, r.GID, gids)
		if err != nil {
			return err
		}
		cmd.SysProcAttr = attr
		// Probe as the original user, with the restored PATH, not root's PATH.
		probe := exec.Command(r.Executable, "reboot", "_transport")
		probe.Dir, probe.Env, probe.SysProcAttr = cmd.Dir, cmd.Env, cmd.SysProcAttr
		transport, err := probe.Output()
		if err != nil {
			return err
		}
		if err = json.Unmarshal(transport, &r.ExecutionMode); err != nil {
			return err
		}
		if r.ExecutionMode == "tmux" {
			r.TmuxSession = rebootTmuxSession(*r)
			r.AttachCommand = rebootTmuxAttach(*r)
		}
		lease, err := j.Lock()
		if err != nil {
			return err
		}
		err = j.Save(r)
		_ = lease.Release()
		if err != nil {
			return err
		}
		raw, err := json.Marshal(r)
		if err != nil {
			return err
		}
		cmd.Stdin = bytes.NewReader(raw)
		log, err := os.OpenFile(filepath.Join(j.Dir, r.ID+".log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
		if err != nil {
			return err
		}
		defer log.Close()
		cmd.Stdout, cmd.Stderr = log, log
		return cmd.Run()
	default:
		return errors.New("unknown internal reboot operation")
	}
}

func validateRebootResume(r rebootresume.Record) error {
	if err := r.Validate(); err != nil {
		return err
	}
	if uint32(os.Getuid()) != r.UID {
		return errors.New("resume user mismatch")
	}
	boot, err := rebootBootID()
	if err != nil {
		return err
	}
	if boot != r.ResumeBootID || boot == r.BootID {
		return errors.New("resume boot mismatch")
	}
	return nil
}

func resumeAfterReboot(r rebootresume.Record, stdout, stderr io.Writer) error {
	if err := validateRebootResume(r); err != nil {
		return err
	}
	var readiness map[string]any
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	err := waitRebootReady(ctx, 5*time.Second, func(ctx context.Context) error {
		return rebootHostCall(ctx, r.Engine, "ready", map[string]any{"request_id": r.ID, "boot_id": r.ResumeBootID}, &readiness)
	})
	if err != nil {
		return err
	}
	if r.ExecutionMode == "tmux" || r.ExecutionMode == "" && rebootTransport() == "tmux" {
		tmux, err := exec.LookPath("tmux")
		if err != nil {
			return finishLostReboot(r, err)
		}
		return runRebootTmux(r, readiness, tmux, stdout, stderr)
	}
	return runRebootContinuation(r, readiness, stdout, stderr)
}

// During boot IPv6 can become usable before the host's bound IPv4 route.
// Readiness is read-only: retrying that IP mismatch within the existing deadline
// never retries native execution or weakens the server's binding policy.
func waitRebootReady(ctx context.Context, interval time.Duration, probe func(context.Context) error) error {
	for {
		err := probe(ctx)
		if err == nil {
			return nil
		}
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Status >= 400 && apiErr.Status < 500 && apiErr.Status != 429 && apiErr.Code != "ip_mismatch" {
			return err
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("reboot readiness deadline: %w", err)
		case <-time.After(interval):
		}
	}
}

// rebootObserveEvery is how long a continuation first waits before it asks
// whether the operator stopped it. Tests shorten it in the helper process that
// runs the supervisor. Each answer without a stop doubles the wait, up to
// rebootObserveBackoff times this: an interactive continuation stays open for
// as long as the operator uses it, and the 2026-12-15 census counted its
// 15-second question as a constant 60 requests every 15 minutes.
var rebootObserveEvery = 15 * time.Second

const rebootObserveBackoff = 4

// nextRebootObserve is the wait after one more answer without a stop.
func nextRebootObserve(wait time.Duration) time.Duration {
	return min(wait*2, rebootObserveEvery*rebootObserveBackoff)
}

func runRebootContinuation(r rebootresume.Record, readiness map[string]any, stdout, stderr io.Writer) (resultErr error) {
	finished := false
	defer func() {
		if !finished {
			resultErr = finishLostReboot(r, resultErr)
		}
	}()
	guard, err := sessionguard.Launch(r.Engine)
	if err != nil {
		return err
	}
	defer guard.Release()
	lock, err := nativewriter.Acquire(r.Engine, r.NativeID)
	if err != nil {
		return err
	}
	defer lock.Release()
	// A one-use continuation is stricter than other resumes: it must find the
	// exact transcript before it starts anything. Fenced for the whole
	// continuation, so housekeeping neither has the session set aside during
	// the check nor deletes it during the turn.
	releaseResume, err := holdNativeResume(context.Background(), r.Engine, r.NativeID)
	defer releaseResume()
	if err != nil {
		return err
	}
	interactive := r.ExecutionMode == "tmux"
	prompt := "Planned host reboot completed. This one-use reboot request " + r.ID + " is consumed. Do not reboot or rearm again. Call agent_self to refresh your launch identity, then continue the SAME task from this checkpoint. Preserve original work message IDs and report their results explicitly.\n\n" + r.Continuation
	ids, _ := json.Marshal(readiness["message_ids"])
	prompt += "\nTransferred original work message IDs: " + string(ids) + "\n"
	env := []string{"CXX_REBOOT_REQUEST_ID=" + r.ID, "CXX_REBOOT_BOOT_ID=" + r.ResumeBootID, "CXX_REBOOT_WRITER_ID=" + r.NativeID, "CXX_AGENT_MESSAGING_UPSTREAM_SESSION_ID=" + r.NativeID}
	var native headlessResult
	turn := func(ctx context.Context) error {
		native = headlessRun{
			Engine: r.Engine, Upstream: r.NativeID, Prompt: prompt + rebootOutputInstruction, Dir: r.Cwd, Executable: r.Executable,
			Env: env, Stdout: stdout, Stderr: stderr,
		}.run(ctx)
		return native.Err
	}
	if interactive {
		turn = func(ctx context.Context) error {
			return runRebootTerminal(ctx, r, prompt+rebootInteractiveOutputInstruction, env)
		}
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- turn(ctx) }()
	wait := rebootObserveEvery
	timer := time.NewTimer(wait)
	defer timer.Stop()
	var runErr error
waitLoop:
	for {
		select {
		case runErr = <-done:
			break waitLoop
		case <-timer.C:
			var state struct {
				Stop bool `json:"stop_requested"`
			}
			checkCtx, checkCancel := context.WithTimeout(context.Background(), 10*time.Second)
			e := rebootContinuationCall(checkCtx, r.Engine, "observe", map[string]any{"request_id": r.ID}, &state)
			checkCancel()
			if e == nil && state.Stop {
				stop()
				<-done
				runErr = errors.New("operator stopped reboot continuation")
				break waitLoop
			}
			wait = nextRebootObserve(wait)
			timer.Reset(wait)
		}
	}
	finishCtx, finishCancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer finishCancel()
	body := map[string]any{"request_id": r.ID, "failed": runErr != nil}
	if !interactive {
		_, report := parseTaskOutput(native.Reply)
		if report != nil && runErr == nil && native.NativeID == r.NativeID {
			body["task_result"] = report
		}
	}
	finished = true
	finishErr := rebootContinuationCall(finishCtx, r.Engine, "finish", body, nil)
	return errors.Join(runErr, finishErr)
}

// runRebootTerminal resumes the session in the tmux pane's own terminal. The
// operator can answer there, so it is the one resume that is not headless.
func runRebootTerminal(ctx context.Context, r rebootresume.Record, prompt string, env []string) error {
	args := rebootInteractiveArgs(r.Engine, r.NativeID, prompt)
	if r.Engine == "kimi" {
		path, err := writePromptFile(prompt)
		if err != nil {
			return err
		}
		defer os.Remove(path)
		args = rebootKimiArgs(r.NativeID, path)
	}
	cmd := exec.Command(r.Executable, args...)
	cmd.Dir = r.Cwd
	// Pipes/tee hide the TTY from provider CLIs. tmux pipe-pane owns logging.
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	attr, err := rebootForegroundAttr(os.Stdin)
	if err != nil {
		return err
	}
	cmd.SysProcAttr = attr
	cmd.Env = append(os.Environ(), env...)
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		stopDaemonProcess(cmd, done)
		return ctx.Err()
	}
}

const rebootInteractiveOutputInstruction = "Call agent_reboot_status and verify the new boot before continuing. For each transferred Peer or Wake task, store its explicit result with agent_task_result or agent_reply using the original message ID. Answer a transferred Portal instruction with agent_receiver_reply and its original message ID. The reboot supervisor does not store these receipts for you. After the checkpoint is handled, remain available for interactive operator input; do not exit this session automatically. A successful reboot alone is not proof that the original task succeeded.\n"

const rebootOutputInstruction = "For each transferred Peer or Wake task, store its explicit result with agent_task_result or agent_reply using the original message ID. Answer a transferred Portal instruction with agent_receiver_reply and its original message ID. The reboot supervisor does not store these receipts for you. Then report the overall continuation outcome as JSON: {\"content\":\"human response\",\"task_result\":{\"status\":\"succeeded|failed|blocked|unknown\",\"summary\":\"plain result (maximum 4096 UTF-8 bytes)\"}}. A successful reboot alone is not proof that the original task succeeded.\n"

func rebootHostCall(ctx context.Context, engine, operation string, body any, out any) error {
	configs, cfg, err := loadMessagingConfigs()
	if err != nil {
		return err
	}
	if engine != "" {
		cfg = configs[engine]
	}
	if cfg == nil {
		return errors.New("signed messaging configuration unavailable")
	}
	client, err := newRelayClient(cfg)
	if err != nil {
		return err
	}
	return doJSON(ctx, client.http, client.baseURL, http.MethodPost, "/host/reboot-handoffs/"+operation, body, map[string]string{"X-API-Key": client.apiKey}, out)
}

// Reconstruct accepted work without injecting its original prompt again. The
// first tool call waits for this restore, including a result/reply immediately
// after reboot. Only the elected MCP owner keeps renewal goroutines.
func (t *channelTracker) restoreReboot(ctx context.Context) error {
	if os.Getenv("CXX_REBOOT_REQUEST_ID") == "" {
		return nil
	}
	t.rebootMu.Lock()
	defer t.rebootMu.Unlock()
	if t.rebootRestored {
		return nil
	}
	var restored struct {
		Peer   []map[string]any `json:"peer"`
		Portal map[string]any   `json:"portal"`
	}
	if err := t.client.post(ctx, "reboot/restore", map[string]any{}, &restored); err != nil {
		return err
	}
	for _, p := range restored.Peer {
		t.track(ctx, stringArg(p, "message_id"), stringArg(p, "claim_id"), p)
	}
	if restored.Portal != nil {
		if t.receiver == nil {
			return errors.New("reboot Portal handoff requires the native receiver")
		}
		t.receiver.mu.Lock()
		t.receiver.pendingPortal = restored.Portal
		t.receiver.mu.Unlock()
	}
	t.rebootRestored = true
	return nil
}
