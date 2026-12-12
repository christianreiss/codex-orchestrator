// Package backoff spaces the retries of one connection or request.
package backoff

import (
	"math/rand/v2"
	"time"
)

// Stable is how long a connection must hold before the next loss counts as a
// new outage instead of one more failed attempt. A variable for tests.
var Stable = 30 * time.Second

const (
	// Floor keeps a lucky draw from retrying at once.
	Floor = 250 * time.Millisecond
	// maxHint bounds a server's Retry-After; a wrong value must not park a
	// host for hours.
	maxHint = 5 * time.Minute
)

// Backoff draws each delay from a window that doubles with every failure. The
// draw covers the whole window: clients that lost the same server at the same
// moment come back spread over it, not together. It is not safe for
// concurrent use.
type Backoff struct {
	First, Max time.Duration

	window    time.Duration
	connected time.Time
	now       func() time.Time
	draw      func(time.Duration) time.Duration
}

// New returns a backoff whose first delay lies within first and whose later
// delays lie within a window of at most limit.
func New(first, limit time.Duration) *Backoff {
	return &Backoff{First: first, Max: limit, now: time.Now, draw: func(window time.Duration) time.Duration { return rand.N(window) }}
}

// Connected notes that the connection stands. The window starts over only if
// it holds: a server that accepts and drops at once keeps its backoff. A loop
// of short requests calls it after every success; the first one counts.
func (b *Backoff) Connected() {
	if b.connected.IsZero() {
		b.connected = b.now()
	}
}

// Next returns the delay before the next attempt. A server's hint is the
// earliest moment, and the hosts that got the same hint spread after it.
func (b *Backoff) Next(hint time.Duration) time.Duration {
	if !b.connected.IsZero() && b.now().Sub(b.connected) >= Stable {
		b.window = 0
	}
	b.connected = time.Time{}
	if b.window == 0 {
		b.window = b.First
	} else {
		b.window = min(b.window*2, b.Max)
	}
	if hint > 0 {
		return min(hint, maxHint) + b.draw(b.First)
	}
	return max(Floor, b.draw(b.window))
}
