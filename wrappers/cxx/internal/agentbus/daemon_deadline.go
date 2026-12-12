package agentbus

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

func deadlineExpired(value string, now time.Time) bool {
	if value == "" {
		return false
	}
	deadline, err := time.Parse(time.RFC3339Nano, value)
	return err != nil || !now.Before(deadline)
}

// daemonDeadline belongs to one host record. A machine that was deleted and
// enrolled again is a new host and must not inherit it.
type daemonDeadline struct {
	HostID    int64  `json:"host_id"`
	ExpiresAt string `json:"expires_at"`
}

// daemonHostID is the host record of the signed config, 0 while none is readable.
func daemonHostID() int64 {
	_, seed, err := loadDaemonConfigs()
	if err != nil || seed == nil {
		return 0
	}
	return seed.Host.ID
}

// Persist the server's first-connection deadline before accepting any work.
// A disconnected daemon and a rebooted service enforce the same deadline.
func rememberDaemonDeadline(settings daemonSettings) error {
	if settings.ExpiresAt == "" {
		return nil
	}
	host := daemonHostID()
	if host == 0 {
		return errors.New("daemon deadline: no readable host configuration")
	}
	dir, err := daemonStateDir()
	if err != nil {
		return err
	}
	body, err := json.Marshal(daemonDeadline{HostID: host, ExpiresAt: settings.ExpiresAt})
	if err != nil {
		return err
	}
	return writeProtectedFile(filepath.Join(dir, "deadline.json"), body)
}

func daemonLocalExpired() bool {
	dir, err := daemonStateDir()
	if err != nil {
		return true
	}
	body, err := os.ReadFile(filepath.Join(dir, "deadline.json"))
	if os.IsNotExist(err) {
		return false
	}
	if err != nil || !json.Valid(body) {
		return true
	}
	// Anything but a deadline of this host record says nothing about it; the
	// server states the current one before it sends work.
	var stored daemonDeadline
	if json.Unmarshal(body, &stored) != nil || !deadlineExpired(stored.ExpiresAt, time.Now()) {
		return false
	}
	host := daemonHostID()
	return host == 0 || host == stored.HostID
}
