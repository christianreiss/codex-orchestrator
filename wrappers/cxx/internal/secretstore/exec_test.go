package secretstore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

// payload is a secret_get reply as the orchestrator sends it.
func payload(slug, value string) string {
	inner, _ := json.Marshal(map[string]any{"slug": slug, "name": slug, "description": nil, "value": value, "tags": []string{}, "last_rotated_at": "2026-11-26T14:00:00Z"})
	return toolReply(string(inner), false)
}

func toolReply(text string, isError bool) string {
	outer, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": "secret-get", "result": map[string]any{"isError": isError, "content": []any{map[string]any{"type": "text", "text": text}}}})
	return string(outer)
}

func notFound(slug string) string {
	inner, _ := json.Marshal(map[string]any{"error": map[string]any{"code": "secret_not_found", "message": "No secret with slug '" + slug + "'"}})
	return toolReply(string(inner), true)
}

// vault answers secret_get from a map and reports a missing slug like the server.
func vault(secrets map[string]string) func(map[string]any) (int, string) {
	return func(args map[string]any) (int, string) {
		slug, _ := args["slug"].(string)
		if value, ok := secrets[slug]; ok {
			return 200, payload(slug, value)
		}
		return 200, notFound(slug)
	}
}

type started struct {
	path string
	argv []string
	env  []string
}

// harness points exec at a test orchestrator and records the process it would become.
func harness(t *testing.T, reply func(map[string]any) (int, string), execErr error) (*[]call, *[]started, *[]string) {
	t.Helper()
	server, calls := serve(t, reply)
	runs, engines := &[]started{}, &[]string{}
	oldConnect, oldReplace := connectFleet, replaceProcess
	t.Cleanup(func() { connectFleet, replaceProcess = oldConnect, oldReplace })
	connectFleet = func(_ context.Context, engine string) (*http.Client, string, string, error) {
		*engines = append(*engines, engine)
		return server.Client(), server.URL, "test", nil
	}
	replaceProcess = func(path string, argv, env []string) error {
		*runs = append(*runs, started{path, argv, env})
		return execErr
	}
	return calls, runs, engines
}

func entries(env []string, name string) []string {
	var found []string
	for _, entry := range env {
		if strings.HasPrefix(entry, name+"=") {
			found = append(found, entry)
		}
	}
	return found
}

func TestParseExec(t *testing.T) {
	o, err := parseExec([]string{"--env", "CXX_TEST_SECRET_SIGNING_KEY=ops.release.key", "--overwrite-env", "--env", "CXX_TEST_SECRET_TOKEN=api-token", "--engine", "grok", "--", "make", "--env", "X=y", "--", "--help"}, "claude")
	if err != nil {
		t.Fatal(err)
	}
	// A dot belongs to the slug; everything after the first -- is the command.
	want := execOptions{bindings: []binding{{"CXX_TEST_SECRET_SIGNING_KEY", "ops.release.key"}, {"CXX_TEST_SECRET_TOKEN", "api-token"}}, overwrite: true, engine: "grok", command: []string{"make", "--env", "X=y", "--", "--help"}}
	if !reflect.DeepEqual(o, want) {
		t.Fatalf("options=%+v", o)
	}
	for _, args := range [][]string{
		{"--env", "A=a", "true"},
		{"--env", "A=a"},
		{"--env", "A=a", "--"},
		{"--env", "A=a", "--", ""},
		{"--", "true"},
		{"--env", "--", "true"},
		{"--env", "A", "--", "true"},
		{"--env", "=a", "--", "true"},
		{"--env", "A=", "--", "true"},
		{"--env", "1A=a", "--", "true"},
		{"--env", "A-B=a", "--", "true"},
		{"--env", "A B=a", "--", "true"},
		{"--env", "A=a", "--env", "A=b", "--", "true"},
		{"--env", "A=a", "--stdin", "--", "true"},
		{"--env", "A=a", "--engine", "gemini", "--", "true"},
		{"--env", "A=a", "--engine", "--", "true"},
	} {
		if _, err := parseExec(args, "codex"); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	if o, err := parseExec([]string{"--env", "A=a", "--", "true"}, ""); err != nil || o.engine != "kimi" {
		t.Fatalf("options=%+v err=%v", o, err)
	}
}

func TestGetReadsTheExactValueAcrossEngines(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			server, calls := serve(t, vault(map[string]string{"ca-key": pem}))
			// The server normalises a slug's case; the reply still names that secret.
			got, err := get(context.Background(), server.Client(), server.URL, "test", engine, "ca-key", time.Time{})
			if err != nil || got != pem {
				t.Fatalf("value=%q err=%v", got, err)
			}
			c := (*calls)[0]
			if len(*calls) != 1 || c.path != "/mcp" || c.apiKey != "test" || c.bearer != "Bearer test" || c.engine != engine || c.tool != "secret_get" || !reflect.DeepEqual(c.arguments, map[string]any{"slug": "ca-key"}) {
				t.Fatalf("calls=%+v", *calls)
			}
		})
	}
}

// A reply that is not understood may be the very text that carries the value.
func TestGetNeverQuotesAReply(t *testing.T) {
	const secret = "s3cr3t-value-that-must-not-leak"
	replies := map[string]func(map[string]any) (int, string){
		"error flag on a payload": func(map[string]any) (int, string) {
			inner, _ := json.Marshal(map[string]any{"slug": "demo", "value": secret})
			return 200, toolReply(string(inner), true)
		},
		"plain text error": func(map[string]any) (int, string) { return 200, toolReply("failed near "+secret, true) },
		"http error":       func(map[string]any) (int, string) { return 503, payload("demo", secret) },
		"another slug":     func(map[string]any) (int, string) { return 200, payload("other", secret) },
		"text is not JSON": func(map[string]any) (int, string) { return 200, toolReply(secret, false) },
		"truncated":        func(map[string]any) (int, string) { return 200, payload("demo", secret)[:120] },
		"wrong id": func(map[string]any) (int, string) {
			return 200, strings.Replace(payload("demo", secret), "secret-get", "other", 1)
		},
		"value not a string": func(map[string]any) (int, string) {
			return 200, toolReply(`{"slug":"demo","value":["`+secret+`"]}`, false)
		},
		"no value": func(map[string]any) (int, string) {
			return 200, toolReply(`{"slug":"demo","note":"`+secret+`"}`, false)
		},
		"empty value": func(map[string]any) (int, string) { return 200, payload("demo", "") },
	}
	for name, reply := range replies {
		t.Run(name, func(t *testing.T) {
			server, _ := serve(t, reply)
			value, err := get(context.Background(), server.Client(), server.URL, "test", "codex", "demo", time.Time{})
			if err == nil || value != "" {
				t.Fatalf("accepted: value=%q", value)
			}
			if strings.Contains(err.Error(), secret) || !strings.Contains(err.Error(), `secret "demo" was not read`) {
				t.Fatalf("error=%v", err)
			}
		})
	}
	// The server's own structured refusal is the one diagnostic passed on.
	server, _ := serve(t, vault(nil))
	if _, err := get(context.Background(), server.Client(), server.URL, "test", "codex", "demo", time.Time{}); err == nil || !strings.Contains(err.Error(), "secret_not_found: No secret with slug 'demo'") {
		t.Fatalf("error=%v", err)
	}
}

func TestExecSetsOnlyTheNamedVariables(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			calls, runs, engines := harness(t, vault(map[string]string{"ops.release.key": pem, "api-token": "tok_123=="}), nil)
			t.Setenv("CXX_TEST_SECRET_KEEP_ME", "inherited")
			var out, errOut bytes.Buffer
			// Two names may share one slug; it is read, and audited, once.
			code := Command([]string{"exec", "--env", "CXX_TEST_SECRET_SIGNING_KEY=ops.release.key", "--env", "CXX_TEST_SECRET_TOKEN=api-token", "--env", "CXX_TEST_SECRET_TOKEN_AGAIN=api-token", "--", "sh", "-c", "release", "--no-rtk", "--help", "a b"}, engine, nil, &out, &errOut)
			if code != 0 || out.Len() != 0 || errOut.Len() != 0 {
				t.Fatalf("code=%d stdout=%q stderr=%q", code, out.String(), errOut.String())
			}
			if len(*calls) != 2 || (*calls)[0].arguments["slug"] != "ops.release.key" || (*calls)[1].arguments["slug"] != "api-token" || (*calls)[0].engine != engine || !reflect.DeepEqual(*engines, []string{engine}) {
				t.Fatalf("calls=%+v engines=%v", *calls, *engines)
			}
			if len(*runs) != 1 {
				t.Fatalf("runs=%d", len(*runs))
			}
			run := (*runs)[0]
			// No shell: the resolved program and the caller's argv, untouched.
			if !filepath.IsAbs(run.path) || filepath.Base(run.path) != "sh" || !reflect.DeepEqual(run.argv, []string{"sh", "-c", "release", "--no-rtk", "--help", "a b"}) {
				t.Fatalf("path=%q argv=%q", run.path, run.argv)
			}
			for name, want := range map[string]string{"CXX_TEST_SECRET_SIGNING_KEY": pem, "CXX_TEST_SECRET_TOKEN": "tok_123==", "CXX_TEST_SECRET_TOKEN_AGAIN": "tok_123==", "CXX_TEST_SECRET_KEEP_ME": "inherited"} {
				if got := entries(run.env, name); !reflect.DeepEqual(got, []string{name + "=" + want}) {
					t.Fatalf("%s entries=%q", name, got)
				}
			}
			if len(run.env) != len(os.Environ())+3 {
				t.Fatalf("environment grew by %d, want 3", len(run.env)-len(os.Environ()))
			}
			for _, arg := range run.argv {
				if strings.Contains(arg, "tok_123") {
					t.Fatalf("value on the command line: %q", run.argv)
				}
			}
		})
	}
}

func TestExecStartsNothingWhenAnySecretFails(t *testing.T) {
	const first = "first-value-that-must-not-leak"
	calls, runs, _ := harness(t, vault(map[string]string{"present": first}), nil)
	var out, errOut bytes.Buffer
	code := Command([]string{"exec", "--env", "CXX_TEST_SECRET_A=present", "--env", "CXX_TEST_SECRET_B=absent", "--", "sh", "-c", "true"}, "claude", nil, &out, &errOut)
	if code != exitNotStarted || len(*runs) != 0 || len(*calls) != 2 || out.Len() != 0 {
		t.Fatalf("code=%d runs=%d calls=%d stdout=%q", code, len(*runs), len(*calls), out.String())
	}
	if text := errOut.String(); strings.Contains(text, first) || !strings.Contains(text, `secret "absent" was not read: secret_not_found`) || !strings.Contains(text, "the command was not started") {
		t.Fatalf("stderr=%q", text)
	}
}

func TestExecRefusesAnExistingVariableUnlessAsked(t *testing.T) {
	for name, current := range map[string]string{"set": "operator-value", "set but empty": ""} {
		t.Run(name, func(t *testing.T) {
			calls, runs, _ := harness(t, vault(map[string]string{"api-token": "tok_123"}), nil)
			t.Setenv("CXX_TEST_SECRET_TOKEN", current)
			var out, errOut bytes.Buffer
			args := []string{"exec", "--env", "CXX_TEST_SECRET_TOKEN=api-token", "--", "sh"}
			if code := Command(args, "codex", nil, &out, &errOut); code != exitNotStarted || len(*calls) != 0 || len(*runs) != 0 || !strings.Contains(errOut.String(), "CXX_TEST_SECRET_TOKEN is already set") || !strings.Contains(errOut.String(), "--overwrite-env") {
				t.Fatalf("code=%d calls=%d runs=%d stderr=%q", code, len(*calls), len(*runs), errOut.String())
			}
			errOut.Reset()
			if code := Command(append([]string{"exec", "--overwrite-env"}, args[1:]...), "codex", nil, &out, &errOut); code != 0 || len(*runs) != 1 || errOut.Len() != 0 {
				t.Fatalf("code=%d runs=%d stderr=%q", code, len(*runs), errOut.String())
			}
			// Exactly one entry: exec does not deduplicate, and the first one wins in most programs.
			if got := entries((*runs)[0].env, "CXX_TEST_SECRET_TOKEN"); !reflect.DeepEqual(got, []string{"CXX_TEST_SECRET_TOKEN=tok_123"}) {
				t.Fatalf("CXX_TEST_SECRET_TOKEN entries=%q", got)
			}
		})
	}
}

func TestExecResolvesTheCommandBeforeReadingAnything(t *testing.T) {
	plain := filepath.Join(t.TempDir(), "not-executable")
	if err := os.WriteFile(plain, []byte("#!/bin/sh\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for command, want := range map[string]int{"cxx-no-such-command-anywhere": exitNotFound, filepath.Join(t.TempDir(), "absent"): exitNotFound, plain: exitNotExecutable} {
		calls, runs, engines := harness(t, vault(map[string]string{"api-token": "tok_123"}), nil)
		var out, errOut bytes.Buffer
		if code := Command([]string{"exec", "--env", "CXX_TEST_SECRET_TOKEN=api-token", "--", command}, "codex", nil, &out, &errOut); code != want || len(*calls) != 0 || len(*runs) != 0 || len(*engines) != 0 || errOut.Len() == 0 {
			t.Fatalf("%s: code=%d want=%d calls=%d runs=%d stderr=%q", command, code, want, len(*calls), len(*runs), errOut.String())
		}
	}
}

func TestExecFailuresNeverPrintAValue(t *testing.T) {
	const secret = "s3cr3t-value-that-must-not-leak"
	run := func(t *testing.T, value string, execErr error) (int, string, int) {
		_, runs, _ := harness(t, vault(map[string]string{"demo": value}), execErr)
		var out, errOut bytes.Buffer
		code := Command([]string{"exec", "--env", "CXX_TEST_SECRET_TOKEN=demo", "--", "sh"}, "codex", nil, &out, &errOut)
		if text := out.String() + errOut.String(); strings.Contains(text, secret) || out.Len() != 0 {
			t.Fatalf("output=%q", text)
		}
		return code, errOut.String(), len(*runs)
	}
	// An environment string ends at its first NUL; a truncated key must not start anything.
	if code, text, runs := run(t, secret+"\x00tail", nil); code != exitNotStarted || runs != 0 || !strings.Contains(text, "NUL") || !strings.Contains(text, "CXX_TEST_SECRET_TOKEN") {
		t.Fatalf("code=%d runs=%d stderr=%q", code, runs, text)
	}
	if code, text, runs := run(t, secret, syscall.E2BIG); code != exitNotExecutable || runs != 1 || !strings.Contains(text, "too large") || !strings.Contains(text, "CXX_TEST_SECRET_TOKEN, 31 bytes") {
		t.Fatalf("code=%d runs=%d stderr=%q", code, runs, text)
	}
	if code, text, _ := run(t, secret, errors.New("exec refused "+secret)); code != exitNotExecutable || !strings.Contains(text, "exec refused [redacted]") {
		t.Fatalf("code=%d stderr=%q", code, text)
	}
}

func TestExecUsage(t *testing.T) {
	_, runs, engines := harness(t, vault(nil), nil)
	var out, errOut bytes.Buffer
	if code := Command([]string{"exec", "--help"}, "", nil, &out, &errOut); code != 0 || !strings.Contains(out.String(), "secret exec --env NAME=SLUG") || errOut.Len() != 0 {
		t.Fatalf("code=%d stdout=%q stderr=%q", code, out.String(), errOut.String())
	}
	out.Reset()
	if code := Command([]string{"--help"}, "", nil, &out, &errOut); code != 0 || !strings.Contains(out.String(), "secret store SLUG") || !strings.Contains(out.String(), "secret exec --env NAME=SLUG") {
		t.Fatalf("code=%d stdout=%q", code, out.String())
	}
	// An unknown subcommand names both, and there is no plaintext `get`.
	out.Reset()
	if code := Command([]string{"get", "demo"}, "", nil, &out, &errOut); code != 2 || out.Len() != 0 || !strings.Contains(errOut.String(), "secret store SLUG") || !strings.Contains(errOut.String(), "secret exec --env NAME=SLUG") {
		t.Fatalf("code=%d stdout=%q stderr=%q", code, out.String(), errOut.String())
	}
	out.Reset()
	if code := Command([]string{"exec", "--env", "CXX_TEST_SECRET_TOKEN=demo", "sh"}, "codex", nil, &out, &errOut); code != exitNotStarted || out.Len() != 0 || len(*runs) != 0 || len(*engines) != 0 {
		t.Fatalf("code=%d stdout=%q runs=%d", code, out.String(), len(*runs))
	}
}
