import QtQml

// When the widget asks the server again. The companion live channel needs an
// Authorization header that QML's WebSocket cannot send, so the widget polls,
// and an idle one backs off: every poll that finds the approvals unchanged (or
// fails) doubles the wait, up to `maxFactor` times the configured interval.
// Any change resets it, and so does `active` (the popup is open, a request is
// pending or a window is open), which keeps the configured interval.
QtObject {
    property int baseSeconds: 30
    property int maxFactor: 8
    property bool active: false
    property int factor: 1
    property string signature: ""
    readonly property int intervalMs: Math.max(5, baseSeconds) * (active ? 1 : factor) * 1000

    // One finished poll: `next` is what it read, or null when it failed.
    function observe(next) {
        if (next !== null && next !== undefined && next !== signature) {
            signature = next
            factor = 1
        } else if (active) {
            factor = 1
        } else {
            factor = Math.min(maxFactor, factor * 2)
        }
    }
    // A user action or an opened popup: ask at the configured interval again.
    function reset() { factor = 1 }
    // Unpaired: the next poll counts as a change.
    function forget() { factor = 1; signature = "" }
}
