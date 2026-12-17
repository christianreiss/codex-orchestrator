package engine

// handOffMarkers belong to the one process that set them: the update,
// re-exec, auth-session and cron hand-offs between a wrapper and its
// continuation. A process that outlives that step (the communicator owner)
// or is started for other work (background maintenance) must not inherit
// them: an inherited restart marker makes a later update look like a loop.
var handOffMarkers = []string{
	"CXX_UPDATE_WRAPPER_DONE", "CXX_UPDATE_WRAPPER_FROM",
	"CODEX_WRAPPER_RESTARTED", "CLAUDE_WRAPPER_RESTARTED", "CGX_WRAPPER_RESTARTED", "CKX_WRAPPER_RESTARTED",
	"CODEX_WRAPPER_RESTART_DEPTH", "CLAUDE_WRAPPER_RESTART_DEPTH",
	"CXX_CRON_ENGINE_ONLY", "CXX_CRON_COORDINATED",
	"CDX_AUTH_SESSION_HANDOFF", "CLX_AUTH_SESSION_HANDOFF",
}

// HandOffMarkers returns the variables no inheriting process may keep.
func HandOffMarkers() []string {
	return append([]string(nil), handOffMarkers...)
}

// IsHandOffMarker reports whether name is one of HandOffMarkers.
func IsHandOffMarker(name string) bool {
	for _, marker := range handOffMarkers {
		if marker == name {
			return true
		}
	}
	return false
}
