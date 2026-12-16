package agentportal

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

// Claude Code's startup channel notice looks a `plugin:` channel up in its
// installed-plugins registry and nowhere else. A --plugin-dir plugin is never
// listed there, so every launch ended in
// `plugin:cxx-receiver@inline · plugin not installed` although the channel had
// registered. A static record satisfies the notice. Claude Code loads nothing
// from it, so its installPath does not have to exist (checked on 2.1.348).
//
// The path is always under ~/.claude: a managed launch strips
// CLAUDE_CONFIG_DIR from the native child.
func pluginRegistryPath(home string) string {
	return filepath.Join(home, ".claude", "plugins", "installed_plugins.json")
}

const inlinePluginKey = PluginName + "@inline"

// ensureInlinePluginRecord is best-effort: the record only silences a notice,
// so it must never fail a launch.
func ensureInlinePluginRecord() {
	home, err := os.UserHomeDir()
	if err != nil {
		return
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	record, err := json.Marshal([]map[string]any{{
		"scope":       "user",
		"installPath": filepath.Join(home, ".claude", "plugins", PluginName+"-inline"),
		"version":     "1.0.0",
		"installedAt": now,
		"lastUpdated": now,
	}})
	if err != nil {
		return
	}
	_ = editPluginRegistry(pluginRegistryPath(home), true, func(plugins map[string]json.RawMessage) bool {
		if _, ok := plugins[inlinePluginKey]; ok {
			return false
		}
		plugins[inlinePluginKey] = record
		return true
	})
}

// RemoveInlinePluginRecord takes the record out again, for an uninstall of clx.
func RemoveInlinePluginRecord(home string) error {
	return editPluginRegistry(pluginRegistryPath(home), false, func(plugins map[string]json.RawMessage) bool {
		if _, ok := plugins[inlinePluginKey]; !ok {
			return false
		}
		delete(plugins, inlinePluginKey)
		return true
	})
}

// editPluginRegistry rewrites Claude Code's own registry only when change asks
// for it, keeping every field it does not know. A file of another shape or
// version, or one that is not a regular file, is left alone.
func editPluginRegistry(path string, create bool, change func(map[string]json.RawMessage) bool) error {
	document := map[string]json.RawMessage{}
	plugins := map[string]json.RawMessage{}
	mode := os.FileMode(0o600)
	info, err := os.Lstat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		if !create {
			return nil
		}
		document["version"] = json.RawMessage("2")
	case err != nil:
		return err
	case !info.Mode().IsRegular():
		return nil
	default:
		mode = info.Mode().Perm()
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if json.Unmarshal(raw, &document) != nil || string(document["version"]) != "2" {
			return nil
		}
		if json.Unmarshal(document["plugins"], &plugins) != nil || plugins == nil {
			return nil
		}
	}
	if !change(plugins) {
		return nil
	}
	body, err := json.Marshal(plugins)
	if err != nil {
		return err
	}
	document["plugins"] = body
	out, err := json.MarshalIndent(document, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	staged, err := os.CreateTemp(filepath.Dir(path), ".installed_plugins-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(staged.Name())
	_, writeErr := staged.Write(out)
	if err := errors.Join(writeErr, staged.Chmod(mode), staged.Close()); err != nil {
		return err
	}
	return os.Rename(staged.Name(), path)
}
