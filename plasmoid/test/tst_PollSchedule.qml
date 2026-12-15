import QtQuick
import QtTest
import "../org.codex.orchestrator/contents/ui" as Widget

TestCase {
    name: "PollSchedule"
    Component {
        id: schedule
        Widget.PollSchedule { baseSeconds: 30 }
    }
    function make() { return createTemporaryObject(schedule, this) }

    function test_unchanged_reads_double_the_wait_up_to_the_cap() {
        const s = make()
        s.observe("a")
        compare(s.intervalMs, 30000)
        const seen = []
        for (let i = 0; i < 5; i++) { s.observe("a"); seen.push(s.intervalMs / 1000) }
        compare(seen, [60, 120, 240, 240, 240])
    }
    function test_a_change_returns_to_the_configured_interval() {
        const s = make()
        s.observe("a"); s.observe("a"); s.observe("a")
        compare(s.intervalMs, 120000)
        s.observe("b")
        compare(s.intervalMs, 30000)
    }
    function test_failed_reads_back_off_and_keep_the_last_signature() {
        const s = make()
        s.observe("a")
        s.observe(null); s.observe(null)
        compare(s.intervalMs, 120000)
        s.observe("a")
        compare(s.intervalMs, 240000)
    }
    function test_active_keeps_the_configured_interval() {
        const s = make()
        s.observe("a"); s.observe("a"); s.observe("a")
        s.active = true
        compare(s.intervalMs, 30000)
        s.observe("a")
        s.active = false
        compare(s.intervalMs, 30000)
    }
    function test_reset_and_forget() {
        const s = make()
        s.observe("a"); s.observe("a")
        s.reset()
        compare(s.intervalMs, 30000)
        s.observe("a"); s.observe("a")
        s.forget()
        compare(s.intervalMs, 30000)
        s.observe("a")
        compare(s.intervalMs, 30000)
    }
    function test_interval_never_below_five_seconds() {
        const s = make()
        s.baseSeconds = 1
        compare(s.intervalMs, 5000)
    }
}
