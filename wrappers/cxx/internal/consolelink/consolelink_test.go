package consolelink

import "testing"

func TestPlaceNamesTheHostPage(t *testing.T) {
	t.Cleanup(func() { Set("", 0) })

	Set("", 0)
	if got, want := Place(), "the Orchestrator console (Hosts, then this host)"; got != want {
		t.Fatalf("Place without a config = %q, want %q", got, want)
	}

	Set("https://orchestrator.example.net/", 12)
	if got, want := HostPage(), "https://orchestrator.example.net/admin/hosts/12"; got != want {
		t.Fatalf("HostPage = %q, want %q", got, want)
	}
	if got, want := Place(), "https://orchestrator.example.net/admin/hosts/12"; got != want {
		t.Fatalf("Place = %q, want %q", got, want)
	}

	for _, bad := range []struct {
		base string
		id   int64
	}{
		{"https://orchestrator.example.net", 0},
		{"orchestrator.example.net", 12},
		{"https://orchestrator.example.net/\x1b]0;x\a", 12},
		{"https://orchestrator example.net", 12},
	} {
		Set(bad.base, bad.id)
		if got := HostPage(); got != "" {
			t.Fatalf("Set(%q, %d) kept page %q", bad.base, bad.id, got)
		}
	}
}
