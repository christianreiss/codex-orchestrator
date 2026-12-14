// Package consolelink names the Orchestrator console page where an operator
// acts on this host. The console has no "Admin" label and no "Host Detail"
// page, so messages that send someone there must not guess at the path. The
// signed wrapper config carries the server's public base URL and this host's
// id; loading it records the page once per process, and every message that
// points at the console uses Place.
package consolelink

import (
	"fmt"
	"strings"
	"sync/atomic"
	"unicode"
)

var page atomic.Pointer[string]

// Set records the console page of this host from the signed config. A missing
// id or a base URL that is not a plain http(s) URL clears it, so Place falls
// back to naming the way through the console.
func Set(baseURL string, hostID int64) {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if hostID <= 0 || !plainURL(base) {
		page.Store(nil)
		return
	}
	link := fmt.Sprintf("%s/admin/hosts/%d", base, hostID)
	page.Store(&link)
}

// HostPage is the absolute console URL of this host, or "" when unknown.
func HostPage() string {
	if p := page.Load(); p != nil {
		return *p
	}
	return ""
}

// Place is where an operator acts on this host: the absolute console page
// when the config named it, otherwise the way there through the console.
func Place() string {
	if p := HostPage(); p != "" {
		return p
	}
	return "the Orchestrator console (Hosts, then this host)"
}

func plainURL(s string) bool {
	if !strings.HasPrefix(s, "https://") && !strings.HasPrefix(s, "http://") {
		return false
	}
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) || r > unicode.MaxASCII {
			return false
		}
	}
	return true
}
