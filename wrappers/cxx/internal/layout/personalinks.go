package layout

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// PersonaLinkChanges is what one persona link reconciliation did. Unwritable
// lists directories that needed a change this process could not make; the
// doctor reports them, the runtime stays silent.
type PersonaLinkChanges struct {
	Created    []string
	Removed    []string
	Unwritable []string
}

// PersonaLinkIssue is one persona link that does not match the host's engine
// assignment. Missing names an assigned engine without a link; stale names a
// link that still dispatches to this cxx for an engine that is no longer
// assigned. Target is the link text a repair would create.
type PersonaLinkIssue struct {
	Dir, Name, Engine, State, Target string
	Writable                         bool
}

// Path is the full path of the link the issue is about.
func (i PersonaLinkIssue) Path() string { return filepath.Join(i.Dir, i.Name) }

// FixCommand is the shell command that repairs this one issue, prefixed with
// sudo when the directory is not writable by the current user.
func (i PersonaLinkIssue) FixCommand() string {
	prefix := ""
	if !i.Writable {
		prefix = "sudo "
	}
	if i.State == "stale" {
		return prefix + "rm " + shellWord(i.Path())
	}
	return prefix + "ln -s " + shellWord(i.Target) + " " + shellWord(i.Path())
}

var personaEngines = []string{EngineCodex, EngineClaude, EngineGrok, EngineKimi}

// ReconcilePersonaLinks converges every directory that holds this cxx's
// persona links with the host's engine assignment: it creates the link for
// each engine in enabled that has none, then removes the link for each engine
// in remove that still resolves to this cxx. Only the canonical directory and
// PATH directories already carrying one of our links are considered, and a
// directory this process cannot write is left untouched and reported back.
//
// remove must be an authoritative removal set (the server explicitly said the
// engine is no longer assigned); it is never derived as "all engines minus
// enabled", because a suspended or unprobed engine keeps its link. Foreign
// files, directories and symlinks to anything else are never touched.
func ReconcilePersonaLinks(ctx context.Context, executable string, enabled, remove []string) (PersonaLinkChanges, error) {
	var changes PersonaLinkChanges
	if !personaLinksSupported {
		return changes, nil
	}
	canonical, ok := personaCanonical(executable)
	if !ok {
		return changes, nil
	}
	enabled = normalizeEngines(enabled)
	keep := map[string]bool{}
	for _, engine := range enabled {
		keep[engine] = true
	}
	var drop []string
	for _, engine := range normalizeEngines(remove) {
		if !keep[engine] {
			drop = append(drop, engine)
		}
	}
	err := WithTargetLock(ctx, canonical, func() error {
		var errs []error
		for _, dir := range personaLinkDirs(canonical) {
			var create, del []string
			for _, engine := range enabled {
				path := filepath.Join(dir, aliasForEngine(engine))
				if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
					create = append(create, path)
				}
			}
			for _, engine := range drop {
				path := filepath.Join(dir, aliasForEngine(engine))
				if ownedPersonaLink(path, canonical) {
					del = append(del, path)
				}
			}
			if len(create) == 0 && len(del) == 0 {
				continue
			}
			if !dirWritable(dir) {
				changes.Unwritable = append(changes.Unwritable, dir)
				continue
			}
			target := personaLinkTarget(dir, canonical)
			// Create before removing so a directory never loses its last
			// persona link (and with it the marker that makes it ours).
			for _, path := range create {
				created, err := createPersonaLink(path, target)
				if err != nil {
					errs = append(errs, fmt.Errorf("create persona link %s: %w", path, err))
				} else if created {
					changes.Created = append(changes.Created, path)
				}
			}
			for _, path := range del {
				// Re-check right before removal: never remove an entry that was
				// replaced by something foreign since it was inspected.
				if !ownedPersonaLink(path, canonical) {
					continue
				}
				if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
					errs = append(errs, fmt.Errorf("remove persona link %s: %w", path, err))
				} else if err == nil {
					changes.Removed = append(changes.Removed, path)
				}
			}
		}
		return errors.Join(errs...)
	})
	return changes, err
}

// PersonaLinkDrift reports, without changing anything, how the persona links
// of this cxx differ from assigned. Unlike ReconcilePersonaLinks it judges
// every engine outside assigned, because a report needs no removal authority.
func PersonaLinkDrift(executable string, assigned []string) []PersonaLinkIssue {
	if !personaLinksSupported {
		return nil
	}
	canonical, ok := personaCanonical(executable)
	if !ok {
		return nil
	}
	want := map[string]bool{}
	for _, engine := range normalizeEngines(assigned) {
		want[engine] = true
	}
	if len(want) == 0 {
		return nil
	}
	var issues []PersonaLinkIssue
	for _, dir := range personaLinkDirs(canonical) {
		writable := dirWritable(dir)
		target := personaLinkTarget(dir, canonical)
		for _, engine := range personaEngines {
			name := aliasForEngine(engine)
			path := filepath.Join(dir, name)
			issue := PersonaLinkIssue{Dir: dir, Name: name, Engine: engine, Target: target, Writable: writable}
			if want[engine] {
				if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
					issue.State = "missing"
					issues = append(issues, issue)
				}
			} else if ownedPersonaLink(path, canonical) {
				issue.State = "stale"
				issues = append(issues, issue)
			}
		}
	}
	return issues
}

// personaCanonical returns the migrated cxx artifact the links dispatch to.
// Anything else (a legacy persona binary, a test binary) has no links to
// reconcile.
func personaCanonical(executable string) (string, bool) {
	canonical, err := CanonicalExecutable(executable)
	if err != nil || filepath.Base(canonical) != "cxx" {
		return "", false
	}
	info, err := os.Stat(canonical)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	if resolved, err := filepath.EvalSymlinks(canonical); err == nil {
		canonical = resolved
	}
	return filepath.Clean(canonical), true
}

// personaLinkDirs lists the canonical directory followed by every PATH
// directory that already holds one of our links: the cxx link EnsurePathVisible
// publishes (text exactly the canonical path), or a persona symlink resolving
// to this cxx (transition-shim heal or a manual link). Directories are
// de-duplicated by their resolved path, so /usr/local/sbin -> bin counts once.
func personaLinkDirs(canonical string) []string {
	home := filepath.Dir(canonical)
	dirs := []string{home}
	seen := map[string]bool{resolvedDir(home): true}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" || !filepath.IsAbs(dir) {
			continue
		}
		key := resolvedDir(dir)
		if seen[key] {
			continue
		}
		seen[key] = true
		if holdsOurLinks(key, canonical) {
			dirs = append(dirs, key)
		}
	}
	return dirs
}

func resolvedDir(dir string) string {
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(dir)
}

func holdsOurLinks(dir, canonical string) bool {
	if text, err := os.Readlink(filepath.Join(dir, "cxx")); err == nil && text == canonical {
		return true
	}
	for _, engine := range personaEngines {
		if ownedPersonaLink(filepath.Join(dir, aliasForEngine(engine)), canonical) {
			return true
		}
	}
	return false
}

// ownedPersonaLink reports whether path is a symlink that resolves to this
// cxx. A regular file, a directory, a dangling link or a link to any other
// target belongs to someone else.
func ownedPersonaLink(path, canonical string) bool {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		return false
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return false
	}
	return filepath.Clean(resolved) == canonical
}

// personaLinkTarget is the link text a new persona link gets: the relative
// "cxx" the installer and EnsureAliases write beside the artifact, and the
// absolute canonical path elsewhere, which uninstall's pathVisibleLinks
// recognizes and cleans up.
func personaLinkTarget(dir, canonical string) string {
	if resolvedDir(dir) == resolvedDir(filepath.Dir(canonical)) {
		return "cxx"
	}
	return canonical
}

// createPersonaLink stages a symlink under a unique name and renames it into
// place only while path is still absent. It reports false without error when
// another writer created path first.
func createPersonaLink(path, target string) (bool, error) {
	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return false, err
	}
	tmp := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".cxx-persona-"+hex.EncodeToString(nonce[:]))
	if err := os.Symlink(target, tmp); err != nil {
		return false, err
	}
	defer os.Remove(tmp)
	if _, err := os.Lstat(path); err == nil {
		return false, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if err := os.Rename(tmp, path); err != nil {
		return false, err
	}
	return true, nil
}

func shellWord(s string) string {
	if s != "" && strings.IndexFunc(s, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._-+:@", r))
	}) < 0 {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
