package kimi

import (
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestPromptArgsFollowTheProvenVersion(t *testing.T) {
	big := strings.Repeat("界", 40000)
	file := func(text string) string {
		path := filepath.Join(t.TempDir(), "prompt")
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		return "--file=" + path
	}
	for _, text := range []string{"plain", "- list item", "--auto", "-p", "- one\n--two\n", strings.Repeat("a", PromptArgumentMaxBytes)} {
		for _, source := range []string{"--stdin", file(text)} {
			args := []string{"--output-format", "stream-json", "-S", "id", "-p", source, "-m", "model"}
			for _, version := range []string{"2.11.0", "2.11.1", "3.0.0"} {
				got, err := PromptArgs(version, args, strings.NewReader(text))
				if err != nil || !reflect.DeepEqual(got, args) {
					t.Fatalf("Kimi %s reads %s itself: %q %v", version, source, got, err)
				}
			}
			for _, version := range []string{"2.5.3", "2.10.0", "2.11.0-beta.1", ""} {
				want := []string{"--output-format", "stream-json", "-S", "id", "--prompt=" + text, "-m", "model"}
				got, err := PromptArgs(version, args, strings.NewReader(text))
				if err != nil || !reflect.DeepEqual(got, want) {
					t.Fatalf("Kimi %s needs the argument: %q %v", version, got, err)
				}
			}
		}
	}
	for _, source := range []string{"--stdin", file(big)} {
		if _, err := PromptArgs("2.11.0", []string{"-p", source}, strings.NewReader(big)); err != nil {
			t.Fatalf("limit applied to 2.11.0: %v", err)
		}
		if got, err := PromptArgs("2.10.0", []string{"-p", source}, strings.NewReader(big)); err == nil || err.Error() != "Kimi prompt exceeds 100000 UTF-8 bytes" {
			t.Fatalf("limit lifted for 2.10.0: %d arguments, %v", len(got), err)
		}
	}
	if _, err := PromptArgs("2.10.0", []string{"-p", "--file=" + filepath.Join(t.TempDir(), "missing")}, nil); err == nil {
		t.Fatal("missing prompt file accepted")
	}
}

func TestPromptArgsLeaveEveryOtherInvocationAlone(t *testing.T) {
	stdin := strings.NewReader("terminal input")
	for _, args := range [][]string{nil, {"-c"}, {"-p", "text"}, {"-p", "- text"}, {"-m", "-p", "--stdin"}, {"--", "-p", "--stdin"}, {"-p"}} {
		if got, err := PromptArgs("2.10.0", args, stdin); err != nil || !reflect.DeepEqual(got, args) {
			t.Fatalf("%q became %q, %v", args, got, err)
		}
	}
	if left, _ := io.ReadAll(stdin); string(left) != "terminal input" {
		t.Fatalf("read %q too much from stdin", left)
	}
}
