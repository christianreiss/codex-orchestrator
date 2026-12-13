package accessonly

import (
	"context"
	"time"
)

// ReadinessInterval is how often a running launch re-checks its leased
// credentials.
const ReadinessInterval = 30 * time.Second

// Readiness re-checks the leased credentials every interval until ctx ends.
// A credential the provider no longer serves (fatal) calls onFatal once and
// returns.
func Readiness(ctx context.Context, interval time.Duration, refresh func(context.Context, time.Duration) error, fatal func(error) bool, onFatal func()) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			// A 404 is re-checked before it counts: a lease without a live
			// provider attachment answers it for under a second at a time.
			err := refresh(ctx, 6*time.Second)
			if fatal(err) {
				onFatal()
				return
			}
		}
	}
}
