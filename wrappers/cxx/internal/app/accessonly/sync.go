package accessonly

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/user"
	"path/filepath"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentbus"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/memoryrouting"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rtk"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/skillstore"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
)

// ResourceSync is one checked resource of a managed sync.
type ResourceSync struct {
	Checked bool
	Updated bool
	// Failed marks a check that ran and could not complete; it warns.
	Failed bool
}

// SyncSummary is what a managed sync did, for the boot card.
type SyncSummary struct {
	Skills, Config ResourceSync
	Sessions       *orchestrator.FleetSessions
	Concurrent     bool
}

// SyncCore is what managed content sync needs from an engine.
type SyncCore interface {
	ParseCore
	Wrapper() string
	Label() string
	Home() (string, error)
	StateDir() (string, error)
	FindCLI() (string, error)
	ProbeVersion(ctx context.Context, path string) (string, error)
	Skills() (skillstore.Store, error)
	AtomicWrite(path string, raw []byte, mode os.FileMode) error
	SyncConfig(home string, body []byte, owned []string) error
	StripManagedContent(home string) error
	// InstructionsOnDisk is the digest the fleet instructions in path are
	// compared by, and the bytes a rewrite keeps in front of them (an
	// engine whose memory reminder lives in the same file keeps it).
	InstructionsOnDisk(path string, reminderEnabled bool) (digest string, keep []byte)
	// NativeSkills is the bootstrap's skill set for this engine; nil when
	// the server sent none.
	NativeSkills(bundle *orchestrator.BundleResponse) []skillstore.Item
}

func SyncManaged(ctx context.Context, core SyncCore, cfg *config.Config, client *orchestrator.Client, concurrent ...bool) error {
	_, err := SyncMeasuredManagedWith(ctx, core, cfg, client, len(concurrent) > 0 && concurrent[0])
	if err == nil {
		agentbus.ReconcileConfiguredHostDaemon(cfg, updateprogress.Output(ctx, os.Stderr))
	}
	if err == nil {
		err = rtk.Sync(ctx, cfg)
	}
	return err
}

// SyncMeasuredManagedWith converges instructions, config, native skills and
// peer engines. unlocked mirrors cdx --allow-concurrent-sync: the operator
// explicitly accepts writing while another lifecycle of the engine holds the lock.
func SyncMeasuredManagedWith(ctx context.Context, core SyncCore, cfg *config.Config, client *orchestrator.Client, unlocked bool) (summary SyncSummary, syncErr error) {
	engine, label := core.Engine(), core.Label()
	if communicator.SyncManaged(client.BaseURL) {
		ctx = communicator.WithSyncConfig(ctx, cfg)
		out, err := communicator.Sync(ctx, client.BaseURL, engine, "", "content", false, false, nil, 0, "")
		if err == nil {
			err = out.Err()
		}
		if len(out.Sessions) > 0 {
			_ = json.Unmarshal(out.Sessions, &summary.Sessions)
		}
		skills, settings := out.Resources["skills"], out.Resources["config"]
		summary.Skills = ResourceSync{Checked: skills.Checked, Updated: skills.Updated, Failed: skills.Error != ""}
		summary.Config = ResourceSync{Checked: settings.Checked, Updated: settings.Updated, Failed: settings.Error != ""}
		return summary, err
	}

	release, err := communicator.Fence(ctx, client.BaseURL, engine, "")
	if err != nil {
		return summary, err
	}
	defer release()
	if !unlocked {
		lock, err := ipc.TryAcquireExclusive(core.Wrapper() + "-sync")
		if err != nil {
			return summary, fmt.Errorf("managed %s sync lock: %w", label, err)
		}
		defer lock.Release()
	}
	home, err := core.Home()
	if err != nil {
		return summary, err
	}
	store, err := core.Skills()
	if err != nil {
		return summary, err
	}
	bundle, err := client.SyncBootstrap(ctx, orchestrator.BundleRequest{Engine: engine, IncludeAuth: false, Home: home, Skills: store.Digests(), VersionProbe: func(c context.Context) string {
		path, e := core.FindCLI()
		if e != nil {
			return "unknown"
		}
		v, _ := core.ProbeVersion(c, path)
		return v
	}})
	if err != nil {
		var refusal *orchestrator.HTTPError
		scope, disabled := orchestrator.EngineDisabledScope(err)
		if (errors.As(err, &refusal) && memoryrouting.TrustLost(refusal.Code)) || (disabled && scope == config.EngineDisabledScopeHost) {
			cleanupErr := core.StripManagedContent(home)
			if cleanupErr != nil {
				return summary, errors.Join(err, cleanupErr)
			}
		}
		if disabled {
			return summary, errors.New(config.EngineDisabledMessage(engine, scope))
		}
		return summary, fmt.Errorf("%s managed sync unavailable: %w", label, err)
	}
	summary.Sessions = bundle.Sessions
	// SyncBootstrap already unwraps resource objects to document bytes.
	if body := bundle.Agents; len(body) > 0 {
		digest := sha256.Sum256(body)
		onDisk, keep := core.InstructionsOnDisk(filepath.Join(home, "AGENTS.md"), bundle.MemoryRouting != nil && bundle.MemoryRouting.Enabled)
		if onDisk != hex.EncodeToString(digest[:]) {
			if err := core.AtomicWrite(filepath.Join(home, "AGENTS.md"), append(append([]byte{}, keep...), body...), 0o600); err != nil {
				return summary, err
			}
			summary.Config.Updated = true
		}
		state, err := core.StateDir()
		if err != nil {
			return summary, err
		}
		if err := core.AtomicWrite(filepath.Join(state, "managed-agents.sha256"), []byte(hex.EncodeToString(digest[:])), 0o600); err != nil {
			return summary, err
		}
	}
	if body := bundle.Config; len(body) > 0 || bundle.ConfigOwnedPaths != nil {
		path := filepath.Join(home, "config.toml")
		before := DocumentDigest(path)
		if err := core.SyncConfig(home, body, bundle.ConfigOwnedPaths); err != nil {
			return summary, err
		}
		summary.Config.Checked = true
		summary.Config.Updated = summary.Config.Updated || before != DocumentDigest(path)
	}
	if bundle.MemoryRouting != nil {
		updated, err := memoryrouting.ApplyWithWarnings(engine, home, bundle.MemoryRouting, nil, func(err error) {
			Warn(client, "memory routing reminder left unchanged", err)
		})
		summary.Config.Checked = true
		summary.Config.Updated = summary.Config.Updated || updated
		if err != nil {
			return summary, err
		}
	}
	// The engine loads its native skill store. Skill failures warn like
	// cdx/clx: they never block a launch or a content sync.
	if items := core.NativeSkills(bundle); items != nil {
		updated, err := store.Apply(items)
		summary.Skills = ResourceSync{Checked: err == nil, Updated: updated, Failed: err != nil}
		if err != nil {
			Warn(client, "native "+label+" skills sync incomplete", err)
		}
	} else {
		// An older server sends no bundle; prove the MCP listing is reachable.
		var skills map[string]any
		if err := client.JSON(ctx, http.MethodGet, "/skills?engine="+engine, nil, &skills, 0); err != nil {
			summary.Skills.Failed = true
			Warn(client, label+" skills listing unavailable", err)
		} else {
			summary.Skills.Checked = true
		}
	}
	username := os.Getenv("USER")
	if current, err := user.Current(); err == nil {
		username = current.Username
	}
	hostname, _ := os.Hostname()
	if username != "" {
		_ = client.JSON(ctx, http.MethodPost, "/host/users", map[string]any{"username": username, "hostname": hostname}, nil, 0)
	}
	if os.Getenv("CXX_COMMUNICATOR_SYNC") != "1" {
		if err := ReconcilePeers(ctx, cfg); err != nil {
			Warn(client, "peer engine reconcile incomplete", err)
		}
	}
	return summary, nil
}

// DocumentDigest is the sha256 of a file, or "" when it cannot be read.
func DocumentDigest(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

// ReconcilePeers fetches the signed configs of the host's other engines and
// keeps every enabled engine's alias.
func ReconcilePeers(ctx context.Context, cfg *config.Config) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	engines := config.EnabledEngines(cfg.Host, cfg.Engine)
	var errs error
	for _, engine := range engines {
		if engine == cfg.Engine {
			continue
		}
		item, err := fleetconfig.Fetch(ctx, cfg, engine)
		if errors.Is(err, fleetconfig.ErrEngineDisabled) {
			continue
		}
		if err == nil {
			err = fleetconfig.Persist(ctx, item)
		}
		if err != nil {
			errs = errors.Join(errs, fmt.Errorf("%s config: %w", engine, err))
		}
	}
	_, err = layout.EnsureAliases(ctx, exe, engines)
	return errors.Join(errs, err)
}

// Wait only at a cancellable boundary; NotifyContext must still be able to
// stop a launch queued behind another process's exclusive content sync.
func AcquireContentLease(ctx context.Context, core SyncCore) (*ipc.Lock, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		lock, err := ipc.TryAcquireShared(core.Wrapper() + "-sync")
		if !errors.Is(err, ipc.ErrHeld) {
			return lock, err
		}
		timer := time.NewTimer(50 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}
