package backoff

import (
	"testing"
	"time"
)

// After a server restart every host loses its connection in the same instant.
func TestAFleetDoesNotReturnInTheSameSecond(t *testing.T) {
	const hosts = 86
	perSecond := map[int]int{}
	for range hosts {
		b := New(10*time.Second, time.Minute)
		b.Connected()
		b.now = func() time.Time { return time.Now().Add(time.Hour) }
		delay := b.Next(0)
		if delay < Floor || delay > 10*time.Second {
			t.Fatal(delay)
		}
		perSecond[int(delay/time.Second)]++
	}
	for second, count := range perSecond {
		if count > hosts/3 {
			t.Fatalf("%d of %d hosts returned in second %d", count, hosts, second)
		}
	}
	if len(perSecond) < 5 {
		t.Fatalf("hosts returned within %d seconds", len(perSecond))
	}
}

func TestWindowGrowsToItsLimitAndStartsOverOnlyAfterAStableConnection(t *testing.T) {
	now := time.Unix(0, 0)
	b := New(time.Second, 5*time.Second)
	b.now = func() time.Time { return now }
	b.draw = func(window time.Duration) time.Duration { return window }
	for _, want := range []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 5 * time.Second, 5 * time.Second} {
		if got := b.Next(0); got != want {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
	b.Connected()
	now = now.Add(Stable - time.Second)
	if got := b.Next(0); got != 5*time.Second {
		t.Fatalf("a short connection reset the window: %v", got)
	}
	b.Connected()
	now = now.Add(Stable)
	if got := b.Next(0); got != time.Second {
		t.Fatalf("a stable connection kept the window: %v", got)
	}
}

func TestServerHintIsTheEarliestMoment(t *testing.T) {
	b := New(2*time.Second, time.Minute)
	for range 100 {
		if got := b.Next(42 * time.Second); got < 42*time.Second || got > 44*time.Second {
			t.Fatal(got)
		}
	}
	if got := b.Next(24 * time.Hour); got > maxHint+2*time.Second {
		t.Fatal(got)
	}
}
