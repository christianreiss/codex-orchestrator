package agentportal

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// LocalReceiver is one native session of this user whose broker runs on this
// machine.
type LocalReceiver struct {
	SessionID string `json:"session_id"`
	Socket    string `json:"socket"`
	Engine    string `json:"engine"`
}

func receiverRegistry() (string, error) {
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(cache, "codex-orchestrator", "receivers"), nil
}

// register records the receiver and returns the path of its entry.
func (r LocalReceiver) register() (string, error) {
	directory, err := receiverRegistry()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(directory, r.SessionID+".json")
	data, err := json.Marshal(r)
	if err != nil {
		return "", err
	}
	return path, os.WriteFile(path, data, 0o600)
}

// LocalReceivers lists the running receivers. A killed session cannot remove
// its own entry, so entries whose broker is gone are removed here.
func LocalReceivers() ([]LocalReceiver, error) {
	directory, err := receiverRegistry()
	if err != nil {
		return nil, err
	}
	files, _ := filepath.Glob(filepath.Join(directory, "*.json"))
	var out []LocalReceiver
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			continue
		}
		var entry LocalReceiver
		if json.Unmarshal(data, &entry) != nil {
			continue // being written by a starting broker
		}
		if brokerGone(entry.Socket) {
			_ = os.Remove(file)
			continue
		}
		out = append(out, entry)
	}
	return out, nil
}

// brokerGone is true only for a missing socket or one nobody listens on. A
// busy or unreachable broker still owns its entry.
func brokerGone(socket string) bool {
	connection, err := net.DialTimeout("unix", socket, time.Second)
	if err == nil {
		_ = connection.Close()
		return false
	}
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED)
}
