package update

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfcheck"
)

const selfCheckTimeout = 30 * time.Second

// configPathEnv names the variable that selects an engine's signed config.
var configPathEnv = map[string]string{
	config.EngineCodex:  "CDX_CONFIG_PATH",
	config.EngineClaude: "CLX_CONFIG_PATH",
	config.EngineGrok:   "CGX_CONFIG_PATH",
	config.EngineKimi:   "CKX_CONFIG_PATH",
}

// RefusedError means a release was not installed on purpose: the signed
// configuration does not name it, or it cannot serve this host. The running
// binary is untouched, so maintenance can go on with it.
type RefusedError struct {
	Version string
	Err     error
}

func (e *RefusedError) Error() string {
	return fmt.Sprintf("cxx %s was not installed, the current version stays: %v", e.Version, e.Err)
}
func (e *RefusedError) Unwrap() error { return e.Err }
func (e *RefusedError) Diagnostic() (string, []string) {
	return "The offered cxx release was refused, so the current version stays", []string{
		fmt.Sprintf("cxx %s: %v", e.Version, e.Err),
		"Tell the administrator of this Orchestrator. The update is tried again later.",
	}
}

// checkCandidate lets the downloaded binary prove on this host that it is the
// release cfg names and that it can use the host's signed configurations.
// Tests replace it.
var checkCandidate = func(ctx context.Context, path string, cfg *config.Config) error {
	// A caller may run on a config outside the default location (--config).
	// Both sides must judge that file.
	var overrides map[string]string
	if source := cfg.SourcePath(); source != "" {
		overrides = map[string]string{cfg.Engine: source}
	}
	report, err := runSelfCheck(ctx, path, overrides)
	if err == nil {
		if cmp, cmpErr := CompareVersions(report.Version, cfg.Wrapper.Version); cmpErr != nil || cmp != 0 {
			err = fmt.Errorf("it reports version %q", report.Version)
		} else {
			err = selfcheck.Covers(selfcheck.Run(buildinfo.Version, overrides), report)
		}
	}
	if err != nil {
		return &RefusedError{cfg.Wrapper.Version, err}
	}
	return nil
}

func runSelfCheck(ctx context.Context, path string, overrides map[string]string) (selfcheck.Report, error) {
	var report selfcheck.Report
	checkCtx, cancel := context.WithTimeout(ctx, selfCheckTimeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(checkCtx, path, selfcheck.Command, "--json")
	cmd.Env = os.Environ()
	for engine, source := range overrides {
		cmd.Env = append(cmd.Env, configPathEnv[engine]+"="+source)
	}
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	runErr := cmd.Run()
	// A failed check still prints its report, which names the reason.
	if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
		if runErr == nil {
			runErr = err
		}
		detail := strings.TrimSpace(stderr.String())
		if len(detail) > 500 {
			detail = detail[:500]
		}
		return report, fmt.Errorf("self-check did not finish: %w: %s", runErr, detail)
	}
	return report, nil
}
