package agentbus

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// The git bundle shows the advisor the caller's working tree: where it is,
// what is committed, and the uncommitted diff. It never touches the network
// and takes no optional lock, so peers committing in the same tree are safe.
const (
	gitBundleDiffLimit   = 300 << 10
	gitBundleStatusLimit = 64 << 10
	gitBundleUntracked   = 200
)

var gitBundleTimeout = 10 * time.Second

var errNotGitRepository = errors.New("not a git repository")

// limitedBuffer keeps the first limit bytes and counts the rest. The buffer
// is a field, not embedded: an embedded bytes.Buffer's ReadFrom would let
// io.Copy bypass the limit.
type limitedBuffer struct {
	buf     bytes.Buffer
	limit   int
	dropped int64
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - b.buf.Len(); room < len(p) {
		if room > 0 {
			b.buf.Write(p[:room])
		}
		b.dropped += int64(len(p) - max(room, 0))
		return len(p), nil
	}
	return b.buf.Write(p)
}

func (b *limitedBuffer) String() string { return b.buf.String() }

// gitOutput runs one read-only git command in dir.
func gitOutput(ctx context.Context, dir string, limit int, args ...string) (string, int64, error) {
	ctx, cancel := context.WithTimeout(ctx, gitBundleTimeout)
	defer cancel()
	full := append([]string{"-C", dir, "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "-c", "color.ui=false"}, args...)
	cmd := exec.CommandContext(ctx, "git", full...)
	var env []string
	for _, entry := range os.Environ() {
		// A caller inside a git hook would otherwise point every command at
		// that repository instead of dir.
		if name, _, _ := strings.Cut(entry, "="); name == "GIT_DIR" || name == "GIT_WORK_TREE" || name == "GIT_INDEX_FILE" || name == "GIT_COMMON_DIR" || name == "GIT_OBJECT_DIRECTORY" || name == "GIT_NAMESPACE" || name == "GIT_PREFIX" {
			continue
		}
		env = append(env, entry)
	}
	cmd.Env = append(env, "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_PAGER=cat", "LC_ALL=C")
	out := &limitedBuffer{limit: limit}
	cmd.Stdout = out
	err := cmd.Run()
	if ctx.Err() != nil {
		return out.String(), out.dropped, fmt.Errorf("git %s timed out", args[0])
	}
	return out.String(), out.dropped, err
}

// buildGitBundle renders the working tree facts of dir; source says where
// dir came from.
func buildGitBundle(ctx context.Context, dir, source string, now time.Time) ([]byte, error) {
	if dir == "" {
		return nil, errNotGitRepository
	}
	if _, err := exec.LookPath("git"); err != nil {
		return nil, errors.New("git unavailable")
	}
	top, _, err := gitOutput(ctx, dir, 4096, "rev-parse", "--show-toplevel")
	top = strings.TrimSpace(top)
	if err != nil || top == "" {
		if ctx.Err() != nil {
			return nil, errors.New("timed out")
		}
		return nil, errNotGitRepository
	}
	var b strings.Builder
	b.WriteString("# Fleet Advisor context: git working tree of the calling session (redacted)\n")
	fmt.Fprintf(&b, "generated_at: %s\ndirectory: %s (%s)\ntoplevel: %s\n", now.UTC().Format(time.RFC3339), dir, source, top)
	branch, _, _ := gitOutput(ctx, top, 4096, "symbolic-ref", "--short", "-q", "HEAD")
	if branch = strings.TrimSpace(branch); branch == "" {
		branch = "(detached HEAD)"
	}
	fmt.Fprintf(&b, "branch: %s\n", branch)
	head, _, headErr := gitOutput(ctx, top, 4096, "rev-parse", "--verify", "-q", "HEAD")
	head = strings.TrimSpace(head)
	if headErr != nil || head == "" {
		head = ""
		b.WriteString("head: (no commits yet)\n")
	} else {
		fmt.Fprintf(&b, "head: %s\n", head)
	}
	upstream, _, err := gitOutput(ctx, top, 4096, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
	if upstream = strings.TrimSpace(upstream); err != nil || upstream == "" {
		b.WriteString("upstream: none\n")
	} else if counts, _, err := gitOutput(ctx, top, 4096, "rev-list", "--left-right", "--count", "HEAD...@{upstream}"); err == nil && len(strings.Fields(counts)) == 2 {
		fields := strings.Fields(counts)
		fmt.Fprintf(&b, "upstream: %s (ahead %s, behind %s, as of the last fetch)\n", upstream, fields[0], fields[1])
	} else {
		fmt.Fprintf(&b, "upstream: %s\n", upstream)
	}
	status, dropped, err := gitOutput(ctx, top, gitBundleStatusLimit, "status", "--short")
	b.WriteString("\n## git status --short\n")
	writeSection(&b, status, dropped, err)
	untracked, _, err := gitOutput(ctx, top, 1<<20, "ls-files", "--others", "--exclude-standard")
	var names []string
	if trimmed := strings.TrimRight(untracked, "\n"); trimmed != "" {
		names = strings.Split(trimmed, "\n")
	}
	if err != nil && len(names) == 0 {
		fmt.Fprintf(&b, "\n## untracked files\n(unavailable: %s)\n", shortError(err))
	} else {
		fmt.Fprintf(&b, "\n## untracked files (%d)\n", len(names))
	}
	for i, name := range names {
		if i == gitBundleUntracked {
			fmt.Fprintf(&b, "[… %d more]\n", len(names)-i)
			break
		}
		b.WriteString(name + "\n")
	}
	if head != "" {
		b.WriteString("\n## git diff HEAD (staged and unstaged)\n")
		diff, dropped, err := gitOutput(ctx, top, gitBundleDiffLimit, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD")
		writeSection(&b, diff, dropped, err)
	} else {
		b.WriteString("\n## git diff --cached (staged; no commits yet)\n")
		diff, dropped, err := gitOutput(ctx, top, gitBundleDiffLimit, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--cached")
		writeSection(&b, diff, dropped, err)
		b.WriteString("\n## git diff (unstaged)\n")
		diff, dropped, err = gitOutput(ctx, top, gitBundleDiffLimit, "diff", "--no-ext-diff", "--no-textconv", "--no-color")
		writeSection(&b, diff, dropped, err)
	}
	return []byte(redactSecrets(b.String())), nil
}

func writeSection(b *strings.Builder, text string, dropped int64, err error) {
	switch {
	case err != nil && text == "":
		fmt.Fprintf(b, "(unavailable: %s)\n", shortError(err))
		return
	case text == "" && dropped == 0:
		b.WriteString("(none)\n")
		return
	}
	cut := len(text)
	if i := strings.LastIndexByte(text, '\n'); dropped > 0 && i >= 0 {
		// End on a whole line; the count says how much is missing.
		cut = i + 1
	}
	b.WriteString(text[:cut])
	if !strings.HasSuffix(text[:cut], "\n") {
		b.WriteString("\n")
	}
	if dropped > 0 {
		fmt.Fprintf(b, "[… %d bytes cut]\n", dropped+int64(len(text)-cut))
	}
}

// shortError is one line of an error, bounded for the model's result.
func shortError(err error) string {
	text := strings.TrimSpace(strings.SplitN(err.Error(), "\n", 2)[0])
	return clip(text, 160)
}
