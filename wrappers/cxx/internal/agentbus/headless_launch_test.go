//go:build !windows

package agentbus

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rebootresume"
)

var updateHeadlessLaunches = flag.Bool("update-headless", false, "rewrite testdata/headless_launches.golden")

const headlessUUID = "11111111-1111-4111-8111-111111111111"

func headlessNativeID(engine string) string {
	if engine == config.EngineKimi {
		return testKimiID
	}
	return headlessUUID
}

// headlessStores gives every engine an isolated session store that holds one
// resumable session.
func headlessStores(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	for key, dir := range map[string]string{"CODEX_HOME": ".codex", "CLAUDE_CONFIG_DIR": ".claude", "GROK_HOME": ".grok", "KIMI_CODE_HOME": ".kimi-code"} {
		t.Setenv(key, filepath.Join(home, dir))
	}
	for _, path := range []string{
		".codex/sessions/2026/12/12/rollout-2026-12-12T10-00-00-" + headlessUUID + ".jsonl",
		".claude/projects/-work/" + headlessUUID + ".jsonl",
		".grok/sessions/project/" + headlessUUID + "/summary.json",
		".kimi-code/sessions/project/" + testKimiID + "/agents/main/wire.jsonl",
	} {
		path = filepath.Join(home, path)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// headlessProbe is a native CLI that records how it was started.
func headlessProbe(t *testing.T) (script, out string) {
	t.Helper()
	dir := t.TempDir()
	script, out = filepath.Join(dir, "probe"), filepath.Join(dir, "out")
	if err := os.Mkdir(out, 0o700); err != nil {
		t.Fatal(err)
	}
	body := `#!/bin/sh
out='` + out + `'
pwd > "$out/cwd"
env > "$out/env"
ps -o pgid= -p $$ | tr -d ' ' > "$out/pgid"
echo $$ > "$out/pid"
i=0
for arg in "$@"; do printf '%s' "$arg" > "$out/arg.$(printf %02d $i)"; i=$((i+1)); done
previous=
for arg in "$@"; do
 if [ "$previous" = --prompt-file ]; then cat "$arg" > "$out/promptfile"; ls -l "$arg" | cut -c1-10 > "$out/promptmode"; fi
 previous=$arg
done
cat > "$out/stdin"
`
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	return script, out
}

var headlessRandom = regexp.MustCompile(`(cxx-[a-z-]+-)[0-9]+`)

// headlessRecord renders one launch. Only environment entries the launcher
// itself added or changed are listed.
func headlessRecord(t *testing.T, out, cwd string, prompts map[string]string) string {
	t.Helper()
	read := func(name string) string {
		raw, err := os.ReadFile(filepath.Join(out, name))
		if err != nil {
			t.Fatalf("native fixture did not run: %v", err)
		}
		return string(raw)
	}
	clean := func(text string) string {
		for full, label := range prompts {
			text = strings.ReplaceAll(text, full, label)
		}
		text = strings.ReplaceAll(text, cwd, "<cwd>")
		text = strings.ReplaceAll(text, os.TempDir()+"/", "<tmp>/")
		return strings.ReplaceAll(headlessRandom.ReplaceAllString(text, "${1}N"), "\n", `\n`)
	}
	var b strings.Builder
	args, _ := filepath.Glob(filepath.Join(out, "arg.*"))
	sort.Strings(args)
	for i, arg := range args {
		args[i] = clean(read(filepath.Base(arg)))
	}
	fmt.Fprintf(&b, "  args  %s\n", strings.Join(args, " | "))
	fmt.Fprintf(&b, "  cwd   %s\n", clean(strings.TrimSpace(read("cwd"))))
	fmt.Fprintf(&b, "  group own=%v\n", read("pgid") == read("pid"))
	inherited := map[string]bool{}
	for _, entry := range os.Environ() {
		inherited[entry] = true
	}
	var added []string
	for _, entry := range strings.Split(read("env"), "\n") {
		if strings.HasPrefix(entry, "CXX_") && !inherited[entry] {
			added = append(added, clean(entry))
		}
	}
	sort.Strings(added)
	for _, entry := range added {
		fmt.Fprintf(&b, "  env   %s\n", entry)
	}
	fmt.Fprintf(&b, "  stdin %s\n", clean(read("stdin")))
	if _, err := os.Stat(filepath.Join(out, "promptfile")); err == nil {
		fmt.Fprintf(&b, "  file  %s %s\n", strings.TrimSpace(read("promptmode")), clean(read("promptfile")))
	}
	return b.String()
}

// The command line, environment, directory, process group and prompt channel of
// every headless launch. Run with -update-headless after an intended change and
// name the difference in the commit.
func TestHeadlessLaunchesMatchTheRecordedContract(t *testing.T) {
	oldStart, oldExecutable, oldCall := startNativeCommand, daemonExecutable, rebootContinuationCall
	t.Cleanup(func() {
		startNativeCommand, daemonExecutable, rebootContinuationCall = oldStart, oldExecutable, oldCall
	})
	rebootContinuationCall = func(context.Context, string, string, any, any) error { return nil }
	var got strings.Builder
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		for _, resume := range []bool{false, true} {
			headlessStores(t)
			upstream, label := "", "new"
			if resume {
				upstream, label = headlessNativeID(engine), "resume"
			}
			model, mode := "", ""
			if engine == config.EngineClaude || engine == config.EngineGrok {
				model, mode = "pinned-model", "plan"
			}
			for _, managed := range []bool{false, true} {
				script, out := headlessProbe(t)
				startNativeCommand = func(cmd *exec.Cmd) error { cmd.Path = script; return cmd.Start() }
				daemonExecutable = func() (string, error) { return script, nil }
				cwd := t.TempDir()
				target := map[string]any{"engine": engine, "cwd": cwd, "address": "agent:target", "binding_generation": float64(3)}
				name := "worker"
				if managed {
					name = "daemon peer"
					target["daemon_session_id"], target["daemon_model"], target["daemon_permission_mode"] = "daemon-session", model, mode
				}
				d := &relayDelivery{MessageID: "message", ClaimID: "claim", Kind: "request", WorkKind: "task", Content: "do it", Target: target}
				(&relayClient{}).runNative(context.Background(), &config.Config{Engine: engine}, d, upstream, true)
				fmt.Fprintf(&got, "%s %s %s\n%s", name, engine, label, headlessRecord(t, out, cwd, map[string]string{peerPrompt(d) + "\n" + taskOutputInstruction: "<peer prompt + task output>"}))
			}
			script, out := headlessProbe(t)
			daemonExecutable = func() (string, error) { return script, nil }
			cwd := t.TempDir()
			runDaemonOperation(context.Background(), daemonOperation{ID: "operation", Claim: "claim", Engine: engine, Cwd: cwd, Prompt: "do it", Title: "title",
				Upstream: upstream, Model: model, PermissionMode: mode, Address: "agent:target", Generation: 3})
			fmt.Fprintf(&got, "daemon %s %s\n%s", engine, label, headlessRecord(t, out, cwd, nil))
			if !resume {
				continue
			}
			script, out = headlessProbe(t)
			cwd = t.TempDir()
			startNativeCommand = func(cmd *exec.Cmd) error { return cmd.Start() }
			_ = runRebootContinuation(rebootresume.Record{ID: "reboot", Engine: engine, NativeID: upstream, Cwd: cwd, Executable: script, ResumeBootID: "boot", Continuation: "checkpoint"},
				map[string]any{"message_ids": []any{"message"}}, io.Discard, io.Discard)
			fmt.Fprintf(&got, "reboot %s\n%s", engine, headlessRecord(t, out, cwd, map[string]string{rebootOutputInstruction: "<reboot output>"}))
		}
	}
	golden := filepath.Join("testdata", "headless_launches.golden")
	if *updateHeadlessLaunches {
		if err := os.WriteFile(golden, []byte(got.String()), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(golden)
	if err != nil {
		t.Fatal(err)
	}
	wantLines, gotLines := strings.Split(string(want), "\n"), strings.Split(got.String(), "\n")
	for i := range max(len(wantLines), len(gotLines)) {
		if i >= len(wantLines) || i >= len(gotLines) || wantLines[i] != gotLines[i] {
			t.Fatalf("headless launches differ from %s at line %d:\n got %q\nwant %q", golden, i+1, gotLines[min(i, len(gotLines)-1)], wantLines[min(i, len(wantLines)-1)])
		}
	}
}
