package ipv4

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
)

// aaaaOnlyResolver answers AAAA queries for any name with ::1 and never
// answers A queries, like a resolver whose A lookup for an AAAA-only
// orchestrator name hangs (feedback 7b0eaf22).
func aaaaOnlyResolver(t *testing.T) *net.Resolver {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen fake DNS: %v", err)
	}
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			var parser dnsmessage.Parser
			header, err := parser.Start(buf[:n])
			if err != nil {
				continue
			}
			question, err := parser.Question()
			if err != nil || question.Type != dnsmessage.TypeAAAA {
				continue // A queries hang
			}
			builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: header.ID, Response: true, Authoritative: true, RecursionAvailable: true})
			builder.EnableCompression()
			_ = builder.StartQuestions()
			_ = builder.Question(question)
			_ = builder.StartAnswers()
			_ = builder.AAAAResource(dnsmessage.ResourceHeader{Name: question.Name, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AAAAResource{AAAA: [16]byte{15: 1}})
			answer, err := builder.Finish()
			if err == nil {
				_, _ = pc.WriteTo(answer, from)
			}
		}
	}()
	server := pc.LocalAddr().String()
	return &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "udp", server)
	}}
}

// A hanging IPv4 lookup must not consume the whole dial budget: the
// dual-stack fallback still gets to try the AAAA address.
func TestPreferDialContext_HangingIPv4LookupLeavesBudgetForFallback(t *testing.T) {
	ln, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("IPv6 loopback unavailable in this environment: %v", err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())

	dial := preferDialContext(&net.Dialer{Timeout: 30 * time.Second, Resolver: aaaaOnlyResolver(t)})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, err := dial(ctx, "tcp", net.JoinHostPort("orchestrator.invalid", port))
	if err != nil {
		t.Fatalf("expected the IPv6 fallback to connect, got %v (cause %q)", err, operatorerror.ConnectionCause(err))
	}
	conn.Close()
}

// When the fallback fails too, the reported error is its own connect
// failure, not the expired-deadline lookup of a starved fallback.
func TestPreferDialContext_FallbackFailureReportsConnectLayer(t *testing.T) {
	ln, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("IPv6 loopback unavailable in this environment: %v", err)
	}
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	ln.Close() // nothing listens: the IPv6 connect is refused

	dial := preferDialContext(&net.Dialer{Timeout: 30 * time.Second, Resolver: aaaaOnlyResolver(t)})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, err := dial(ctx, "tcp", net.JoinHostPort("orchestrator.invalid", port))
	if err == nil {
		conn.Close()
		t.Fatal("expected the dial to fail")
	}
	if _, isDNS := errors.AsType[*net.DNSError](err); isDNS {
		t.Fatalf("fallback reported a DNS failure: %v", err)
	}
	if cause := operatorerror.ConnectionCause(err); cause != "connection_refused" {
		t.Fatalf("cause = %q (%v), want connection_refused", cause, err)
	}
}

// An IPv4-only target keeps the IPv4 connect failure: the IPv6 fallback has
// no address for it and must not replace the refusal.
func TestPreferDialContext_IPv4RefusalSurvivesFallback(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp4: %v", err)
	}
	address := ln.Addr().String()
	ln.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := PreferDialContext()(ctx, "tcp", address)
	if err == nil {
		conn.Close()
		t.Fatal("expected the dial to fail")
	}
	if cause := operatorerror.ConnectionCause(err); cause != "connection_refused" {
		t.Fatalf("cause = %q (%v), want connection_refused", cause, err)
	}
}
