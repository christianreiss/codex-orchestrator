package kimi

import (
	"errors"
	"io"
	"os"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeengine"
)

// PromptArgumentMaxBytes bounds a prompt that has to travel as one argument
// (Linux: 128 KiB each).
const PromptArgumentMaxBytes = 100000

// ReadsPromptInput reports whether this Kimi Code release reads the prompt of
// `-p` from --stdin or --file. 2.11.0 added both. A prerelease does not count.
func ReadsPromptInput(version string) bool {
	return (&nativeengine.Store{PinnedVersion: "2.11.0"}).SupportedVersion(version)
}

// PromptArgs fits a headless launch to the installed release. The wrapper's
// own launches name the prompt as `-p --stdin` or `-p --file=PATH`, which
// ReadsPromptInput releases get unchanged: the text never becomes an argument.
// An older release takes it only as one, so its prompt is read here and
// passed as `--prompt=TEXT`, the form that keeps a text starting with `-`.
func PromptArgs(version string, args []string, stdin io.Reader) ([]string, error) {
	if ReadsPromptInput(version) {
		return args, nil
	}
	for i := 0; i+1 < len(args) && args[i] != "--"; i++ {
		path, inFile := strings.CutPrefix(args[i+1], "--file=")
		if args[i] != "-p" || !inFile && args[i+1] != "--stdin" {
			i = nativeargs.ValueEnd("kimi", args, i)
			continue
		}
		if inFile {
			file, err := os.Open(path)
			if err != nil {
				return nil, errors.New("Kimi prompt file unavailable")
			}
			defer file.Close()
			stdin = file
		}
		text, err := io.ReadAll(io.LimitReader(stdin, PromptArgumentMaxBytes+1))
		if err != nil {
			return nil, errors.New("Kimi prompt could not be read")
		}
		if len(text) > PromptArgumentMaxBytes {
			return nil, ErrPromptTooLong
		}
		fitted := append(append([]string(nil), args[:i]...), "--prompt="+string(text))
		return append(fitted, args[i+2:]...), nil
	}
	return args, nil
}

// ErrPromptTooLong refuses a prompt the installed release could only take as
// an argument.
var ErrPromptTooLong = errors.New("Kimi prompt exceeds 100000 UTF-8 bytes")
