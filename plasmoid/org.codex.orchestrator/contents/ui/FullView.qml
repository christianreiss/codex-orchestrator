import QtQuick
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.components as PlasmaComponents
import org.kde.plasma.extras as PlasmaExtras

PlasmaExtras.Representation {
    id: view
    required property var app
    property alias currentPage: tabs.currentIndex

    Layout.minimumWidth: Kirigami.Units.gridUnit * 22
    Layout.minimumHeight: Kirigami.Units.gridUnit * 24
    Layout.preferredWidth: Kirigami.Units.gridUnit * 26
    Layout.preferredHeight: Kirigami.Units.gridUnit * 34
    collapseMarginsHint: true

    header: PlasmaExtras.PlasmoidHeading {
        visible: view.app.paired
        contentItem: ColumnLayout {
            spacing: Kirigami.Units.smallSpacing
            RowLayout {
                spacing: Kirigami.Units.smallSpacing
                PlasmaComponents.TabBar {
                    id: tabs
                    Layout.fillWidth: true
                    PlasmaComponents.TabButton { icon.name: "unlock"; text: view.app.pending > 0 ? i18n("Access (%1)", view.app.pending) : i18n("Access") }
                    PlasmaComponents.TabButton { icon.name: "speedometer"; text: i18n("Accounts") }
                    PlasmaComponents.TabButton { icon.name: "dialog-messages"; text: view.app.unread > 0 ? i18n("Rooms (%1)", view.app.unread) : i18n("Rooms") }
                }
                PlasmaComponents.ToolButton {
                    icon.name: "internet-services"
                    Accessible.name: i18n("Open the console")
                    PlasmaComponents.ToolTip.text: i18n("Open the console")
                    PlasmaComponents.ToolTip.visible: hovered
                    onClicked: view.app.openConsole("/admin/")
                }
                PlasmaComponents.ToolButton {
                    icon.name: "view-refresh"
                    Accessible.name: i18n("Refresh")
                    PlasmaComponents.ToolTip.text: i18n("Refresh")
                    PlasmaComponents.ToolTip.visible: hovered
                    onClicked: view.app.poll()
                }
            }
            RowLayout {
                visible: view.app.error !== ""
                Kirigami.Icon { source: "data-warning"; Layout.preferredWidth: Kirigami.Units.iconSizes.small; Layout.preferredHeight: Kirigami.Units.iconSizes.small }
                PlasmaComponents.Label { Layout.fillWidth: true; wrapMode: Text.Wrap; color: Kirigami.Theme.negativeTextColor; text: view.app.error }
            }
        }
    }

    contentItem: ColumnLayout {
        spacing: Kirigami.Units.smallSpacing

        // A disconnect the server has not confirmed stays visible until somebody checked it.
        Repeater {
            model: view.app.pendingRevocations.slice(-1)
            delegate: Card {
                required property string modelData
                Layout.margins: Kirigami.Units.largeSpacing
                accent: true
                PlasmaComponents.Label {
                    Layout.fillWidth: true
                    wrapMode: Text.Wrap
                    textFormat: Text.PlainText
                    text: view.app.disconnecting === modelData
                        ? i18n("Disconnected here. Checking the server %1…", modelData)
                        : i18n("The server did not confirm the disconnect. Check the KDE Plasma device under My account at %1 and revoke it if it is still there.", modelData)
                }
                PlasmaComponents.Button { visible: view.app.disconnecting !== modelData; text: i18n("I checked it"); onClicked: view.app.clearRevocationNotice(modelData) }
            }
        }
        PairPage {
            visible: !view.app.paired
            app: view.app
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.margins: Kirigami.Units.gridUnit * 1.5
        }
        StackLayout {
            visible: view.app.paired
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.margins: Kirigami.Units.largeSpacing
            currentIndex: tabs.currentIndex
            AccessPage { app: view.app }
            AccountsPage { app: view.app }
            RoomsPage { app: view.app }
        }
    }
}
