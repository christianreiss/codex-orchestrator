.pragma library

// What the widget computes from the server's answers. No QML, so the tests run without Plasma.

// The lengths offered for a host window, in minutes. The server allows up to `max`.
const DURATIONS = [15, 30, 60, 120, 240, 480]
function durations(max) { return DURATIONS.filter(m => m <= (max || 480)) }

// "45 min", "1 h", "1 h 30 min", "2 d 3 h"
function duration(minutes) {
    const m = Math.max(0, Math.round(minutes))
    if (m < 60) return m + " min"
    if (m < 1440) return Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : "")
    const h = Math.floor(m % 1440 / 60)
    return Math.floor(m / 1440) + " d" + (h ? " " + h + " h" : "")
}

// Time from `now` to an ISO time; "" when it has passed or is missing.
function left(iso, now) {
    const ms = iso ? new Date(iso).getTime() - now : NaN
    if (!(ms > 0)) return ""
    return ms < 60000 ? "< 1 min" : duration(ms / 60000)
}

function ago(iso, now) {
    if (!iso) return ""
    const minutes = Math.max(0, (now - new Date(iso).getTime()) / 60000)
    return minutes < 1 ? "" : duration(minutes < 60 ? minutes : Math.floor(minutes / 60) * 60)
}

// A window's reading, or null when there is none that still applies. A reading from before the reset is no reading.
function reading(window, now) {
    if (!window || window.used_percent === null || window.used_percent === undefined) return null
    if (window.reset_passed || (window.resets_at && new Date(window.resets_at).getTime() <= now)) return null
    return window.used_percent
}

function rowWindows(account) {
    return ["short", "long"].map(slot => (account.windows || []).find(w => w.slot === slot)).filter(w => !!w)
}

// How full an account is: its fuller window, because that one stops it first. Null without a reading, never 0.
function occupancy(account, now) {
    let best = null
    for (const w of rowWindows(account)) {
        const percent = reading(w, now)
        if (percent !== null && (!best || percent > best.percent))
            best = { percent: percent, stale: !!w.stale, level: w.level || "none", resets_at: w.resets_at }
    }
    return best
}

function windowName(window) {
    const hours = Math.round(window.label_hours || 0)
    if (window.emulated) return hours ? "~" + hours + " h" : "Estimate"
    if (window.kind === "weekly" || hours === 168) return "Week"
    if (window.kind === "monthly") return "Month"
    if (window.kind === "period") return "Period"
    return hours ? hours + " h" : "Now"
}

// "5 h 36% · Week 45%"
function windowsText(account, now) {
    return rowWindows(account).map(w => {
        const percent = reading(w, now)
        return windowName(w) + " " + (percent === null ? "—" : Math.round(percent) + "%")
    }).join("  ·  ")
}

// A full account whose engine still has another with room is the pool working: its bar stays calm.
function hasRoom(engine) {
    return !["near_quota", "pool_near_quota", "no_usable"].includes(engine.pool ? engine.pool.code : "")
}

// What an account is doing: { text, tone: "bad" | "active" | "plain" }. Nothing to do says nothing.
function state(account, now) {
    const login = account.login ? account.login.code : ""
    if (login === "rejected") return { text: "Sign-in needed", tone: "bad" }
    if (login === "failed") return { text: "Sign-in failed", tone: "bad" }
    if (account.state === "paused") return { text: "Paused", tone: "plain" }
    const usage = account.usage, sessions = account.sessions ? account.sessions.count : 0
    const back = usage ? left(usage.until, now) : ""
    switch (usage ? usage.code : "") {
    case "active": return { text: sessions > 0 ? sessions + (sessions === 1 ? " session" : " sessions") : "In use", tone: "active" }
    case "cooldown_refused":
    case "cooldown_ceiling": return { text: back ? "At limit, back in " + back : "At limit", tone: "plain" }
    case "draining": return { text: usage.target_percent ? "Draining to " + Math.round(usage.target_percent) + "%" : "Draining", tone: "active" }
    case "drain_waiting": return { text: "Draining, waiting", tone: "plain" }
    case "drain_queued": return { text: "Drain queued", tone: "plain" }
    case "drain_done": return { text: "Drain done", tone: "plain" }
    }
    return { text: "", tone: "plain" }
}

// The hosts whose access can be opened and closed, open ones first, filtered by `search`.
function accessHosts(hosts, search) {
    const needle = search.trim().toLowerCase()
    return hosts.filter(h => !h.secure && (!needle || h.fqdn.toLowerCase().includes(needle)))
        .sort((a, b) => (b.access && b.access.open ? 1 : 0) - (a.access && a.access.open ? 1 : 0) || a.fqdn.localeCompare(b.fqdn))
}

const ENGINES = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" }
function engineName(id) { return ENGINES[id] || id }
