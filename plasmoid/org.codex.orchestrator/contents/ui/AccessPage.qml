import QtQuick
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.components as PlasmaComponents
import org.kde.plasma.extras as PlasmaExtras
import "Format.js" as Format

// Who waits for access, what is open and for how long, and every other host one press away.
PlasmaComponents.ScrollView {
    id: page
    required property var app
    readonly property var hosts: Format.accessHosts(app.hosts, search.text)
    // Hosts come from their own read; an open window the list does not know (no `admin.read`) is still shown.
    readonly property var rows: app.hosts.length ? hosts : app.windows.map(w => ({
        id: w.host_id, fqdn: w.fqdn, short_name: w.fqdn.split(".")[0], access: { open: true, until: w.enabled_until, fleet: false }, status: ""
    }))
    PlasmaComponents.ScrollBar.horizontal.policy: PlasmaComponents.ScrollBar.AlwaysOff
    contentWidth: availableWidth

    ColumnLayout {
        width: page.availableWidth
        spacing: Kirigami.Units.largeSpacing

        // Waiting requests
        Repeater {
            model: page.app.requests
            delegate: Card {
                required property var modelData
                accent: true
                RowLayout {
                    spacing: Kirigami.Units.largeSpacing
                    Kirigami.Icon { source: "dialog-password"; Layout.preferredWidth: Kirigami.Units.iconSizes.medium; Layout.preferredHeight: Kirigami.Units.iconSizes.medium }
                    ColumnLayout {
                        spacing: 0
                        PlasmaExtras.Heading { level: 4; text: i18n("%1 wants access", modelData.fqdn); Layout.fillWidth: true; elide: Text.ElideMiddle; textFormat: Text.PlainText }
                        PlasmaComponents.Label {
                            Layout.fillWidth: true
                            elide: Text.ElideRight
                            opacity: 0.7
                            font: Kirigami.Theme.smallFont
                            textFormat: Text.PlainText
                            text: [modelData.engine ? Format.engineName(modelData.engine) : "", modelData.request_ip,
                                modelData.expires_at ? i18n("denied automatically in %1", Format.left(modelData.expires_at, page.app.now)) : ""].filter(t => t).join("  ·  ")
                        }
                    }
                }
                RowLayout {
                    Layout.topMargin: Kirigami.Units.smallSpacing
                    enabled: !page.app.busy["request:" + modelData.id]
                    DurationButton {
                        primary: true
                        label: i18n("Allow for %1")
                        minutes: page.app.defaultMinutes
                        maxMinutes: page.app.maxMinutes
                        onPicked: m => page.app.decide(modelData.id, true, m)
                    }
                    PlasmaComponents.Button { text: i18n("Deny"); onClicked: page.app.decide(modelData.id, false, 0) }
                }
            }
        }

        // One window for all hosts
        Card {
            visible: !!page.app.fleet.open
            RowLayout {
                Kirigami.Icon { source: "unlock"; Layout.preferredWidth: Kirigami.Units.iconSizes.smallMedium; Layout.preferredHeight: Kirigami.Units.iconSizes.smallMedium }
                PlasmaComponents.Label {
                    Layout.fillWidth: true
                    wrapMode: Text.Wrap
                    text: i18n("All hosts are open, %1 left", Format.left(page.app.fleet.enabled_until, page.app.now))
                }
                PlasmaComponents.Button { text: i18n("Close all"); onClicked: page.app.closeFleet() }
            }
        }

        PlasmaExtras.SearchField {
            id: search
            Layout.fillWidth: true
            visible: page.app.hosts.length > 6
            placeholderText: i18n("Find a host…")
        }

        ColumnLayout {
            spacing: 0
            Repeater {
                model: page.rows
                delegate: PlasmaComponents.ItemDelegate {
                    id: row
                    required property var modelData
                    readonly property bool open: !!modelData.access && modelData.access.open
                    readonly property bool own: open && !modelData.access.fleet
                    Layout.fillWidth: true
                    hoverEnabled: true
                    down: false
                    contentItem: RowLayout {
                        spacing: Kirigami.Units.largeSpacing
                        enabled: !page.app.busy["host:" + row.modelData.id]
                        Rectangle {
                            width: Kirigami.Units.smallSpacing * 2; height: width; radius: width / 2
                            color: row.open ? Kirigami.Theme.positiveTextColor : "transparent"
                            border.width: row.open ? 0 : 1
                            border.color: Qt.alpha(Kirigami.Theme.textColor, 0.35)
                        }
                        ColumnLayout {
                            spacing: 0
                            PlasmaComponents.Label { text: row.modelData.short_name || row.modelData.fqdn; Layout.fillWidth: true; elide: Text.ElideRight; font.weight: row.open ? Font.DemiBold : Font.Normal; textFormat: Text.PlainText }
                            PlasmaComponents.Label {
                                Layout.fillWidth: true
                                elide: Text.ElideRight
                                font: Kirigami.Theme.smallFont
                                opacity: 0.7
                                textFormat: Text.PlainText
                                text: row.open ? i18n("Open, %1 left", Format.left(row.modelData.access.until, page.app.now) || i18n("no time"))
                                    : row.modelData.status === "offline" ? i18n("Closed  ·  offline") : i18n("Closed")
                            }
                        }
                        DurationButton {
                            visible: row.own || !row.open
                            label: row.open ? i18n("+ %1") : i18n("Open %1")
                            minutes: page.app.defaultMinutes
                            maxMinutes: page.app.maxMinutes
                            onPicked: m => page.app.enableHost(row.modelData.id, m)
                        }
                        PlasmaComponents.ToolButton {
                            visible: row.own
                            icon.name: "lock"
                            Accessible.name: i18n("Close access to %1", row.modelData.fqdn)
                            PlasmaComponents.ToolTip.text: i18n("Close access")
                            PlasmaComponents.ToolTip.visible: hovered
                            onClicked: page.app.disableHost(row.modelData.id)
                        }
                    }
                }
            }
        }
        PlasmaExtras.PlaceholderMessage {
            Layout.fillWidth: true
            Layout.margins: Kirigami.Units.gridUnit
            visible: page.rows.length === 0 && page.app.pending === 0
            iconName: search.text ? "search" : "security-high"
            text: search.text ? i18n("No host matches") : i18n("Nothing to do")
            explanation: search.text ? "" : i18n("No request is waiting and no host needs its access opened.")
        }
    }
}
