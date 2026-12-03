package quotaadvice

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// DayChoice answers one alias's quota question for the rest of the day. It
// is scoped to the alias that asked (Origin): "cdx, use Claude today" never
// redirects a clx start, and "keep Codex today" never turns clx into cdx.
type DayChoice struct {
	Origin    string    `json:"origin"`
	Engine    string    `json:"engine"`
	Instance  string    `json:"instance"`
	ExpiresAt time.Time `json:"expires_at"`
}

func instanceKey(instance string) string {
	digest := sha256.Sum256([]byte(strings.TrimRight(instance, "/")))
	return hex.EncodeToString(digest[:])
}
func stateDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "codex-orchestrator", "quota-choices"), nil
}

// StatePath is one file per orchestrator URL and invoking alias, so cdx and
// clx never read-modify-write the same file.
func StatePath(instance, origin string) (string, error) {
	dir, err := stateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, instanceKey(instance)+"-"+origin+".json"), nil
}

// legacyStatePath is the pre-0.9.228 file shared by both aliases. It is never
// read (it carries no origin) and is removed by ClearAllChoices.
func legacyStatePath(instance string) (string, error) {
	dir, err := stateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, instanceKey(instance)+".json"), nil
}
func validEngine(engine string) bool { return engine == "codex" || engine == "claude" }
func LoadChoice(path, instance, origin string, now time.Time) *DayChoice {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var choice DayChoice
	if json.Unmarshal(data, &choice) != nil || !validEngine(choice.Engine) || !validEngine(origin) || choice.Origin != origin || choice.Instance != instanceKey(instance) || !choice.ExpiresAt.After(now) || choice.ExpiresAt.After(nextMidnight(now)) {
		return nil
	}
	return &choice
}
func nextMidnight(now time.Time) time.Time {
	return time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, now.Location())
}
func SaveChoice(path, instance, origin, engine string, now time.Time) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	data, err := json.Marshal(DayChoice{Origin: origin, Engine: engine, Instance: instanceKey(instance), ExpiresAt: nextMidnight(now)})
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".choice-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
func ClearChoice(path string) error {
	err := os.Remove(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// ClearAllChoices removes every daily choice for this orchestrator URL: both
// aliases' files and the legacy shared file.
func ClearAllChoices(instance string) error {
	paths := []string{}
	for _, origin := range []string{"codex", "claude"} {
		p, err := StatePath(instance, origin)
		if err != nil {
			return err
		}
		paths = append(paths, p)
	}
	legacy, err := legacyStatePath(instance)
	if err != nil {
		return err
	}
	for _, p := range append(paths, legacy) {
		if err := ClearChoice(p); err != nil {
			return err
		}
	}
	return nil
}
