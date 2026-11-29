package accountpool

import (
	"context"
	"errors"
	"time"
)

// ErrSwitchUnsupported is what a NoSwitchAdapter answers where a step must
// fail (commit, report, write).
var ErrSwitchUnsupported = errors.New("live account switching is not implemented for this engine")

// NoSwitchAdapter is a SwitchAdapter that advertises no switch mode, so
// StartSupervisor never runs a supervisor for it and the server keeps the
// launch-time selection. Engine stubs embed it and phase 2 overrides the
// methods (SwitchModes first) once the engine can switch.
type NoSwitchAdapter[G any] struct{}

var _ SwitchAdapter[struct{}] = NoSwitchAdapter[struct{}]{}

func (NoSwitchAdapter[G]) SwitchModes() []string           { return nil }
func (NoSwitchAdapter[G]) Heartbeat(context.Context) error { return nil }
func (NoSwitchAdapter[G]) Idle() bool                      { return false }
func (NoSwitchAdapter[G]) Flush(context.Context, bool) (FlushResult[G], error) {
	return FlushResult[G]{}, ErrSwitchUnsupported
}
func (NoSwitchAdapter[G]) Commit(context.Context, SwitchDirective) (*LeaseResponse, error) {
	return nil, ErrSwitchUnsupported
}
func (NoSwitchAdapter[G]) Report(context.Context, SwitchDirective) error { return ErrSwitchUnsupported }
func (NoSwitchAdapter[G]) MarkRepair()                                   {}
func (NoSwitchAdapter[G]) ClearRepair()                                  {}
func (NoSwitchAdapter[G]) RepairPending() bool                           { return false }
func (NoSwitchAdapter[G]) Apply(*LeaseResponse) (int64, string, error) {
	return 0, "", ErrSwitchUnsupported
}
func (NoSwitchAdapter[G]) Write(context.Context, *LeaseResponse, G) (G, bool, error) {
	var zero G
	return zero, false, ErrSwitchUnsupported
}
func (NoSwitchAdapter[G]) Matches(context.Context, *LeaseResponse) (G, bool) {
	var zero G
	return zero, false
}
func (NoSwitchAdapter[G]) PauseSync()                                          {}
func (NoSwitchAdapter[G]) ResumeSync()                                         {}
func (NoSwitchAdapter[G]) Done(int64, string, *LeaseResponse, G, string)       {}
func (NoSwitchAdapter[G]) PauseRound() (string, bool)                          { return "", false }
func (NoSwitchAdapter[G]) ReportPause(context.Context, string, string, string) {}
func (NoSwitchAdapter[G]) ReportRepair(context.Context) error                  { return nil }
func (NoSwitchAdapter[G]) RepairSince() time.Time                              { return time.Time{} }
