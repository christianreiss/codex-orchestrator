package ipv4

import (
	"context"
	"errors"
	"net"
	"strings"
	"time"
)

// PreferDialContext returns a DialContext suitable for an http.Transport that
// tries an IPv4 connection first and falls back to IPv6 when no IPv4 route
// exists for the address — e.g. an IPv6-only host, or a AAAA-only DNS record.
//
// This exists because a host's orchestrator API key is bound to a single
// source IP (see host-auth.ts enforceIpBinding) and non-roaming hosts are
// rejected the moment their egress address changes. On a dual-stack host
// with IPv6 privacy/temporary addresses, Go's default happy-eyeballs dial
// picks a *different* IPv6 source address on every connection, which a
// secure, non-roaming host can never satisfy. Almost every host was bound
// over IPv4 at registration, so pinning the wrapper's own orchestrator
// traffic to IPv4 by default restores a stable source address without
// requiring an admin to flip roaming on.
func PreferDialContext() func(ctx context.Context, network, address string) (net.Conn, error) {
	return preferDialContext(&net.Dialer{Timeout: 30 * time.Second})
}

func preferDialContext(d *net.Dialer) func(ctx context.Context, network, address string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if !strings.HasPrefix(network, "tcp") {
			return d.DialContext(ctx, network, address)
		}
		// Under a deadline the IPv4 attempt gets at most half of what is left,
		// so a hanging A lookup for an AAAA-only name cannot starve the
		// fallback into a "lookup …: i/o timeout" that hides the real failure.
		ipv4Ctx := ctx
		if deadline, ok := ctx.Deadline(); ok {
			var cancel context.CancelFunc
			ipv4Ctx, cancel = context.WithDeadline(ctx, time.Now().Add(time.Until(deadline)/2))
			defer cancel()
		}
		conn, ipv4Err := d.DialContext(ipv4Ctx, "tcp4", address)
		if ipv4Err == nil {
			return conn, nil
		}
		// IPv4 was just tried: a dual-stack retry would only query and dial it
		// again, so a plain "tcp" dial falls back to IPv6 alone.
		fallback := network
		if fallback == "tcp" {
			fallback = "tcp6"
		}
		conn, err := d.DialContext(ctx, fallback, address)
		if err == nil {
			return conn, nil
		}
		// Report the attempt that got furthest: an IPv4 connect failure beats
		// an IPv6 fallback that found no address.
		if noAddress(err) && !noAddress(ipv4Err) {
			return nil, ipv4Err
		}
		return nil, err
	}
}

// noAddress reports a dial that never reached a connect: the lookup failed or
// returned nothing for the requested family.
func noAddress(err error) bool {
	if _, ok := errors.AsType[*net.DNSError](err); ok {
		return true
	}
	_, ok := errors.AsType[*net.AddrError](err)
	return ok
}
