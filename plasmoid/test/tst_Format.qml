import QtQuick
import QtTest
import "../org.codex.orchestrator/contents/ui/Format.js" as Format

TestCase {
    name: "Format"
    readonly property double now: Date.parse("2026-12-28T08:00:00Z")
    function window(slot, percent, more) { return Object.assign({ slot: slot, label_hours: slot === "short" ? 5 : 168, kind: slot === "short" ? "five_hour" : "weekly", used_percent: percent }, more) }

    function test_every_length_the_server_allows_is_offered() {
        compare(Format.durations(480), [15, 30, 60, 120, 240, 480])
        compare(Format.durations(90), [15, 30, 60])
    }
    function test_lengths_read_as_words() {
        compare(Format.duration(45), "45 min")
        compare(Format.duration(90), "1 h 30 min")
        compare(Format.duration(480), "8 h")
        compare(Format.duration(1500), "1 d 1 h")
        compare(Format.left("2026-12-28T09:35:00Z", now), "1 h 35 min")
        compare(Format.left("2026-12-28T07:59:00Z", now), "")
        compare(Format.left(null, now), "")
    }
    function test_an_account_is_as_full_as_its_fuller_window() {
        compare(Format.occupancy({ windows: [window("short", 100), window("long", 71)] }, now).percent, 100)
        compare(Format.occupancy({ windows: [window("short", 36), window("long", 45)] }, now).percent, 45)
    }
    function test_no_reading_is_never_zero_percent() {
        compare(Format.occupancy({ windows: [window("short", null)] }, now), null)
        compare(Format.occupancy({ windows: [window("short", 90, { resets_at: "2026-12-28T07:00:00Z" })] }, now), null)
        compare(Format.occupancy({ windows: [window("long", 0)] }, now).percent, 0)
        compare(Format.windowsText({ windows: [window("short", null), window("long", 45)] }, now), "5 h —  ·  Week 45%")
    }
    function test_state_names_a_broken_sign_in_first_and_idle_says_nothing() {
        compare(Format.state({ login: { code: "rejected" }, usage: { code: "active" } }, now).tone, "bad")
        compare(Format.state({ login: { code: "ok" }, usage: null }, now).text, "")
        compare(Format.state({ usage: { code: "draining", target_percent: 100 } }, now).text, "Draining to 100%")
        compare(Format.state({ usage: { code: "cooldown_ceiling", until: "2026-12-28T09:20:00Z" } }, now).text, "At limit, back in 1 h 20 min")
    }
    function test_hosts_that_need_a_window_open_ones_first() {
        const hosts = [{ fqdn: "b.x", secure: false, access: { open: false } }, { fqdn: "c.x", secure: false, access: { open: true } },
            { fqdn: "s.x", secure: true, access: null }, { fqdn: "a.x", secure: false, access: { open: false } }]
        compare(Format.accessHosts(hosts, "").map(h => h.fqdn), ["c.x", "a.x", "b.x"])
        compare(Format.accessHosts(hosts, "B.").map(h => h.fqdn), ["b.x"])
    }
}
