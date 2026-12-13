// Package accessonly is the wrapper flow Grok (cgx) and Kimi (ckx) share.
// Both engines only ever hold an access-only projection of a login the server
// refreshes, so argv handling, refusals, managed sync, uninstall and
// maintenance are the same application; each engine package supplies what
// truly differs (names, native home, credential shape, switch adapter)
// through the small ...Core interfaces next to each slice.
package accessonly

// Engine is everything an engine package provides to the shared flow.
type Engine interface {
	ParseCore
	RefusalCore
	UninstallCore
	MaintenanceCore
	SyncCore
	StartupAuthCore
}
