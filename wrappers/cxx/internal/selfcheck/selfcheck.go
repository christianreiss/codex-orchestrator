// Package selfcheck lets a cxx binary prove that it can serve this host before
// it replaces the installed one. It only reads files: no network, no writes.
package selfcheck

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

// Command is the argument the updater runs a candidate binary with.
const Command = "self-check"

// Engine is the result for one signed configuration installed on this host.
type Engine struct {
	Engine string `json:"engine"`
	Path   string `json:"path"`
	OK     bool   `json:"ok"`
	// Expired configs pass: they are authentic, and the launch renews them.
	Expired bool   `json:"expired,omitempty"`
	Error   string `json:"error,omitempty"`
}

// Report is what `cxx self-check --json` prints.
type Report struct {
	OK           bool     `json:"ok"`
	Version      string   `json:"version"`
	ConfigSchema int      `json:"config_schema"`
	SigningKey   bool     `json:"signing_key"`
	Engines      []Engine `json:"engines"`
}

// Run loads every installed signed configuration with this binary's own key.
// A host without any passes with an empty list; the caller decides whether
// that is enough. paths replaces the usual config location of an engine.
func Run(version string, paths map[string]string) Report {
	report := Report{Version: version, ConfigSchema: config.SchemaVersion, Engines: []Engine{}}
	key, keyErr := signing.PublicKey()
	report.SigningKey = keyErr == nil
	report.OK = report.SigningKey
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		path, err := paths[engine], error(nil)
		if path == "" {
			path, err = config.DefaultPathForEngine(engine)
		}
		if err != nil {
			report.Engines = append(report.Engines, Engine{Engine: engine, Error: err.Error()})
			report.OK = false
			continue
		}
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			continue
		}
		result := Engine{Engine: engine, Path: path}
		_, err = config.LoadForEngine(path, key, false, engine)
		var expired *config.ExpiredError
		switch {
		case err == nil:
			result.OK = true
		case errors.As(err, &expired) && expired.Config != nil:
			result.OK, result.Expired = true, true
		default:
			result.Error = err.Error()
			report.OK = false
		}
		report.Engines = append(report.Engines, result)
	}
	return report
}

// RunCommand is `cxx self-check [--json]`.
func RunCommand(args []string, version string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet(Command, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	asJSON := flags.Bool("json", false, "")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprintln(stdout, "Usage: cxx self-check [--json]")
			return 0
		}
		fmt.Fprintln(stderr, "Usage: cxx self-check [--json]")
		return 2
	}
	report := Run(version, nil)
	if *asJSON {
		if err := json.NewEncoder(stdout).Encode(report); err != nil {
			fmt.Fprintln(stderr, "cxx self-check:", err)
			return 1
		}
	} else {
		printReport(stdout, report)
	}
	if !report.OK {
		return 1
	}
	return 0
}

func printReport(w io.Writer, report Report) {
	verdict := "ok"
	if !report.OK {
		verdict = "failed"
	}
	fmt.Fprintf(w, "cxx %s self-check: %s\n", report.Version, verdict)
	if !report.SigningKey {
		fmt.Fprintln(w, "  no usable signing key is built in")
	}
	if len(report.Engines) == 0 {
		fmt.Fprintln(w, "  no signed configuration is installed")
	}
	for _, engine := range report.Engines {
		state := "ok"
		switch {
		case !engine.OK:
			state = engine.Error
		case engine.Expired:
			state = "ok (expired, renewed at the next start)"
		}
		fmt.Fprintf(w, "  %s: %s\n", engine.Engine, state)
	}
}

// Covers compares a candidate's report with the running binary's own one and
// explains why the candidate must not replace it. Every configuration that
// works now has to work with the candidate; one that is already broken does not
// block the update that may repair it.
func Covers(current, candidate Report) error {
	if !candidate.SigningKey {
		return errors.New("it has no usable signing key")
	}
	byEngine := map[string]Engine{}
	for _, engine := range candidate.Engines {
		byEngine[engine.Engine] = engine
	}
	working := 0
	var failed []string
	for _, engine := range current.Engines {
		if !engine.OK {
			continue
		}
		working++
		if got := byEngine[engine.Engine]; !got.OK {
			reason := got.Error
			if reason == "" {
				reason = "not found"
			}
			failed = append(failed, config.EngineLabel(engine.Engine)+": "+reason)
		}
	}
	if len(failed) > 0 {
		return fmt.Errorf("it cannot use the signed configuration of this host (%s)", strings.Join(failed, "; "))
	}
	if working == 0 {
		return errors.New("this host has no usable signed configuration to check it against")
	}
	return nil
}
