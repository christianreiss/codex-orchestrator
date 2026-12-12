// Package selfupdate decides whether cxx may replace itself. Every update route
// (cxx update, cdx|clx|cgx|ckx update, cron, startup, communicator) hands an
// offer of the server to this package. Only a release that the host's signed
// configuration names with the same version and digest is installed.
package selfupdate

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

// Offer is the release an unsigned server answer asks the host to install.
type Offer struct {
	Version string
	SHA256  string
}

// Verdict is the judgement of an offer.
type Verdict int

const (
	Invalid  Verdict = iota // a version cannot be compared
	Current                 // the offer is the running version
	Older                   // the offer is a downgrade
	Unsigned                // the signed configuration does not name the offer
	Accepted
)

// Judge compares an offer with the signed configuration and the running version.
func Judge(cfg *config.Config, offer Offer, running string) Verdict {
	cmp, err := update.CompareVersions(offer.Version, running)
	if err != nil {
		return Invalid
	}
	if cmp < 0 {
		return Older
	}
	if cmp == 0 {
		return Current
	}
	digest := strings.TrimSpace(offer.SHA256)
	signed, err := update.CompareVersions(cfg.Wrapper.Version, offer.Version)
	if err != nil || signed != 0 || digest == "" || strings.TrimSpace(cfg.Wrapper.BinaryURL) == "" ||
		!strings.EqualFold(strings.TrimSpace(cfg.Wrapper.BinarySHA256), digest) {
		return Unsigned
	}
	return Accepted
}

// Refresh fetches the host's current signed configuration and stores it where
// cfg came from.
func Refresh(ctx context.Context, cfg *config.Config) (*config.Config, error) {
	fetched, err := fleetconfig.FetchDirect(ctx, cfg, cfg.Engine)
	if err != nil {
		return nil, err
	}
	path := cfg.SourcePath()
	if path != "" {
		if err := fleetconfig.PersistTo(ctx, path, fetched); err != nil {
			return nil, err
		}
	}
	return fetched.Config.WithSourcePath(path), nil
}

// Resolve returns the signed configuration that names the offered release. The
// configuration on disk may be older than the offer, so it is renewed once.
func Resolve(ctx context.Context, cfg *config.Config, offer Offer, running string) (*config.Config, error) {
	verdict := Judge(cfg, offer, running)
	var refreshErr error
	if verdict == Unsigned {
		var fresh *config.Config
		if fresh, refreshErr = Refresh(ctx, cfg); refreshErr == nil {
			cfg = fresh
			verdict = Judge(cfg, offer, running)
		}
	}
	switch verdict {
	case Accepted:
		return cfg, nil
	case Current, Older:
		return nil, refuse(offer, fmt.Errorf("it is not newer than %s", running))
	case Invalid:
		return nil, refuse(offer, errors.New("its version cannot be compared with the installed one"))
	}
	reason := errors.New("the signed configuration of this host does not name this release")
	if refreshErr != nil {
		reason = fmt.Errorf("the signed configuration of this host does not name this release, and it could not be renewed: %w", refreshErr)
	}
	return nil, refuse(offer, reason)
}

// Install verifies the offer and replaces this binary with the signed release.
func Install(ctx context.Context, cfg *config.Config, offer Offer, running string, logger *slog.Logger) (string, error) {
	signed, err := Resolve(ctx, cfg, offer, running)
	if err != nil {
		return "", err
	}
	return update.Install(ctx, signed, logger)
}

func refuse(offer Offer, reason error) error {
	return &update.RefusedError{Version: offer.Version, Err: reason}
}
