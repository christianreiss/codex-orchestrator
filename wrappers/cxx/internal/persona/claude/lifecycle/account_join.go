package lifecycle

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// A launch that started without a provider lease (the server was not
// reachable, the pool was off or had one account) cannot execute its scope's
// switches, and the scope's other launches may all be gone (2026-11-29: the
// only leased session was killed and the pending switch had nobody left to
// run it). So it keeps asking: once the engine has a pool of two or more
// accounts it joins with a lease of its own (accountpool.Context.Join) and
// starts the switch supervisor like any leased launch.
var (
	lateJoinFirst = 30 * time.Second
	lateJoinEvery = 2 * time.Minute
)

// lateJoinWanted reports that the engine has an account pool worth a lease.
var lateJoinWanted = func(ctx context.Context, client *orchestrator.Client) bool {
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	raw, err := accountpool.ListAccounts(cctx, client, "claude", "")
	if err != nil {
		return false
	}
	var view struct {
		Accounts []json.RawMessage `json:"accounts"`
		Data     *struct {
			Accounts []json.RawMessage `json:"accounts"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &view) != nil {
		return false
	}
	if view.Data != nil && len(view.Accounts) == 0 {
		view.Accounts = view.Data.Accounts
	}
	return len(view.Accounts) >= 2
}

// lateJoin is the join step, replaceable in tests.
var lateJoin = func(ctx context.Context, client *orchestrator.Client) (func(), *accountpool.LeaseResponse, error) {
	return client.Pool.Join(ctx, client)
}

// lateSwitcher starts the supervisor after a join, replaceable in tests.
var lateSwitcher = startAccountSwitcher

// lateSwitcherReady reports that lateSwitcher will start a supervisor (it
// is a no-op without the credentials path). A Claude lease is the scope's
// claim that this launch executes switches, so the launch joins only when it
// can (cxx 0.9.222); a lease without a supervisor would leave a pending
// switch to nobody.
var lateSwitcherReady = func() bool {
	_, err := claude.AuthPath()
	return err == nil
}

// startLateJoin runs the join attempts for a lease-less launch and returns a
// stop that ends the supervisor and then releases the lease.
func startLateJoin(ctx context.Context, client *orchestrator.Client, connection *agentportal.ConnectionRuntime, watch *restartableAuthWatch, logger *slog.Logger) func() {
	if client == nil || client.Pool == nil {
		return func() {}
	}
	// The account tools answer before the join too (through a leased sibling
	// or as a next-launch choice), and siblings see this launch's turns.
	connection.SetAccountHandler(accountToolHandler(client, client.Pool))
	connection.SetClaudeTurnObserver(client.Pool.SetSessionTurn)
	var mu sync.Mutex
	stopSwitch, stopLease := func() {}, func() {}
	jctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		wait := lateJoinFirst
		mythosRefused := false
		for {
			if !sleepContext(jctx, wait) {
				return
			}
			wait = lateJoinEvery
			if !lateJoinWanted(jctx, client) || !lateSwitcherReady() {
				continue
			}
			stop, lease, err := lateJoin(jctx, client)
			if err != nil {
				if message, refused := accountpool.ModelAccountUnavailable(err); refused {
					// A Mythos session no CVP-verified account can take: said
					// once, and asked again far less often (each refusal is
					// audited on the server) until an account is flagged.
					if !mythosRefused {
						logger.Info("lease-less Claude launch cannot join the account pool", "reason", message)
					}
					mythosRefused = true
					wait = lateJoinEvery * 5
					continue
				}
				logger.Debug("lease-less Claude launch could not join the account pool", "err", err)
				continue
			}
			mu.Lock()
			if jctx.Err() != nil {
				mu.Unlock()
				stop()
				return
			}
			stopLease = stop
			// The auth watcher registered with the launch's binding; the
			// join may have moved it.
			watch.Restart()
			stopSwitch = lateSwitcher(ctx, client, connection, watch, logger)
			mu.Unlock()
			logger.Info("lease-less Claude launch joined the account pool", "account", lease.AccountID)
			return
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			<-done
			mu.Lock()
			switchStop, leaseStop := stopSwitch, stopLease
			mu.Unlock()
			switchStop()
			leaseStop()
			connection.SetClaudeTurnObserver(nil)
		})
	}
}
