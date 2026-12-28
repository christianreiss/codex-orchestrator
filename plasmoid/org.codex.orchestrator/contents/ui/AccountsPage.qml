import QtQuick
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.components as PlasmaComponents
import org.kde.plasma.extras as PlasmaExtras
import "Format.js" as Format

// How full is each account: one number and one bar, as in the Android app.
PlasmaComponents.ScrollView {
    id: page
    required property var app
    PlasmaComponents.ScrollBar.horizontal.policy: PlasmaComponents.ScrollBar.AlwaysOff
    contentWidth: availableWidth

    ColumnLayout {
        width: page.availableWidth
        spacing: Kirigami.Units.largeSpacing * 1.5
        Repeater {
            model: page.app.engines
            delegate: ColumnLayout {
                id: engine
                required property var modelData
                readonly property bool calm: Format.hasRoom(modelData)
                Layout.fillWidth: true
                spacing: Kirigami.Units.smallSpacing * 1.5
                PlasmaExtras.Heading { level: 4; opacity: 0.75; text: Format.engineName(engine.modelData.engine) }
                Repeater {
                    model: engine.modelData.accounts
                    delegate: Card {
                        id: account
                        required property var modelData
                        readonly property var full: Format.occupancy(modelData, page.app.now)
                        readonly property var doing: Format.state(modelData, page.app.now)
                        RowLayout {
                            PlasmaComponents.Label { text: account.modelData.name; font.weight: Font.DemiBold; Layout.fillWidth: true; elide: Text.ElideRight; Layout.alignment: Qt.AlignBaseline; textFormat: Text.PlainText }
                            PlasmaExtras.Heading {
                                level: 2
                                Layout.alignment: Qt.AlignBaseline
                                font.features: { "tnum": 1 }
                                opacity: account.full && !account.full.stale ? 1 : 0.6
                                text: account.modelData.unlimited ? i18n("Unlimited") : account.full ? Math.round(account.full.percent) + "%" : "—"
                            }
                        }
                        UsageBar {
                            visible: !account.modelData.unlimited
                            Layout.fillWidth: true
                            value: account.full ? account.full.percent : -1
                            opacity: account.full && account.full.stale ? 0.5 : 1
                            fill: engine.calm || !account.full ? Kirigami.Theme.highlightColor
                                : account.full.level === "critical" ? Kirigami.Theme.negativeTextColor
                                : account.full.level === "warn" ? Kirigami.Theme.neutralTextColor : Kirigami.Theme.highlightColor
                        }
                        RowLayout {
                            PlasmaComponents.Label {
                                Layout.fillWidth: true
                                elide: Text.ElideRight
                                font: Kirigami.Theme.smallFont
                                text: account.doing.text
                                color: account.doing.tone === "bad" ? Kirigami.Theme.negativeTextColor : account.doing.tone === "active" ? Kirigami.Theme.positiveTextColor : Kirigami.Theme.textColor
                                opacity: account.doing.tone === "plain" ? 0.7 : 1
                            }
                            PlasmaComponents.Label { visible: !account.modelData.unlimited; font: Kirigami.Theme.smallFont; opacity: 0.7; text: Format.windowsText(account.modelData, page.app.now) }
                        }
                    }
                }
            }
        }
        PlasmaExtras.PlaceholderMessage {
            Layout.fillWidth: true
            Layout.margins: Kirigami.Units.gridUnit
            visible: page.app.engines.length === 0
            iconName: "user-identity"
            text: page.app.accountsError ? i18n("Accounts cannot be shown") : i18n("No accounts yet")
            explanation: page.app.accountsError
        }
    }
}
