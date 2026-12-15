package launchpad

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// StatePath is where the last selection is remembered. It is a per-user
// convenience: losing it only moves the cursor back to the configured default.
func StatePath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cxx", "launchpad.json"), nil
}

// stateFile is launchpad.json: the remembered selection at the top level and
// the launch-picker setting beside it. Both are per-user conveniences.
type stateFile struct {
	Selection
	ModelPicker bool `json:"model_picker,omitempty"`
}

func readState(path string) stateFile {
	var s stateFile
	if raw, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(raw, &s)
	}
	return s
}

// LoadModelPicker reports whether an interactive persona launch opens the
// model picker first (`cxx launch-picker on`). Off, and any read failure,
// keep today's behaviour: start straight away.
func LoadModelPicker(path string) bool { return readState(path).ModelPicker }

// SaveModelPicker stores the setting without touching the remembered selection.
func SaveModelPicker(path string, on bool) error {
	s := readState(path)
	s.ModelPicker = on
	return writeState(path, s)
}

// LoadLast reads the remembered selection; any failure means "none".
func LoadLast(path string) *Selection {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var s Selection
	if json.Unmarshal(raw, &s) != nil || s.Engine == "" {
		return nil
	}
	return &s
}

// SaveLast remembers a selection atomically. The mode is not remembered:
// "continue" is a one-off, the next start should default to a new chat.
func SaveLast(path string, sel Selection) error {
	s := readState(path)
	s.Selection = sel
	return writeState(path, s)
}

func writeState(path string, s stateFile) error {
	raw, err := json.Marshal(s)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".launchpad-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(append(raw, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
