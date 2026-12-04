package nativeargs

import "testing"

// Kimi Code 2.9.0 added the hidden root options -w/--worktree [name] (optional
// value) and --worktree-base <ref> (required value). A value spelled like a
// refused command is still a value, so it must neither select that command nor
// be refused as a service; a following flag is not the optional value.
func TestKimi290WorktreeOptionsKeepValuesOpaque(t *testing.T) {
	for _, tc := range []struct {
		args               []string
		worktree, base, p  string
		worktreeSet, isSet bool
	}{
		{args: []string{"-w", "server"}, worktree: "server", worktreeSet: true},
		{args: []string{"--worktree", "rc"}, worktree: "rc", worktreeSet: true},
		{args: []string{"--worktree=web"}, worktree: "web", worktreeSet: true},
		{args: []string{"--worktree-base", "rc", "-w"}, base: "rc", worktreeSet: true},
		{args: []string{"--worktree-base=server", "-w", "app"}, base: "server", worktree: "app", worktreeSet: true},
		{args: []string{"-w", "-p", "server"}, p: "server", worktreeSet: true},
		{args: []string{"-w", "--worktree-base", "exec-server"}, base: "exec-server", worktreeSet: true},
	} {
		if got := UnsupportedService("kimi", tc.args); got != "" {
			t.Fatalf("%q refused as %q", tc.args, got)
		}
		if cmd, _ := Command("kimi", tc.args); cmd != "" {
			t.Fatalf("%q parsed command %q", tc.args, cmd)
		}
		if got := Value("kimi", tc.args, "--worktree"); got != tc.worktree {
			t.Fatalf("%q: worktree=%q want %q", tc.args, got, tc.worktree)
		}
		if got := Value("kimi", tc.args, "--worktree-base"); got != tc.base {
			t.Fatalf("%q: worktree-base=%q want %q", tc.args, got, tc.base)
		}
		if got := Value("kimi", tc.args, "--prompt"); got != tc.p {
			t.Fatalf("%q: prompt=%q want %q", tc.args, got, tc.p)
		}
		if Has("kimi", tc.args, "--worktree") != tc.worktreeSet {
			t.Fatalf("%q: worktree presence", tc.args)
		}
	}
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"server"}, "server"},
		{[]string{"-w", "fix", "server"}, "server"},
		{[]string{"--worktree-base", "main", "web"}, "web"},
	} {
		if got := UnsupportedService("kimi", tc.args); got != tc.want {
			t.Fatalf("%q: refusal %q want %q", tc.args, got, tc.want)
		}
	}
	for _, tc := range []struct {
		args []string
		at   int
		end  int
	}{
		{[]string{"-w"}, 0, 0},
		{[]string{"-w", "--auto"}, 0, 0},
		{[]string{"-w", "name", "--auto"}, 0, 1},
		{[]string{"--worktree-base", "--auto"}, 0, 1},
	} {
		if _, _, end := Option("kimi", tc.args, tc.at); end != tc.end {
			t.Fatalf("%q: end=%d want %d", tc.args, end, tc.end)
		}
	}
}
