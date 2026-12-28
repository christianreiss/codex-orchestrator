import QtQuick
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.components as PlasmaComponents
import org.kde.plasma.extras as PlasmaExtras
import "Format.js" as Format

// The rooms as a list; one press opens the conversation, the arrow leads back.
Item {
    id: page
    required property var app
    readonly property var room: app.rooms.find(r => r.id === app.roomId) || null
    property var drafts: ({})
    property bool sending: false
    property string sendError: ""

    Connections {
        target: page.app
        function onSessionGenerationChanged() { page.drafts = {}; page.sending = false; page.sendError = ""; input.text = "" }
        function onRoomIdChanged() {
            input.text = page.drafts[page.app.roomId]?.text || ""
            page.sendError = page.drafts[page.app.roomId]?.error || ""
        }
    }
    function send() {
        const id = app.roomId, draft = drafts[id]
        if (!draft || !draft.text.trim() || sending) return
        sending = true
        app.sendMessage(id, draft.id, draft.text, (ok, message) => {
            sending = false
            draft.error = message
            if (app.roomId === id) sendError = message
            if (ok && drafts[id] === draft) {
                delete drafts[id]
                if (app.roomId === id) input.text = ""
            }
        })
    }

    PlasmaComponents.ScrollView {
        anchors.fill: parent
        visible: !page.app.roomId
        contentWidth: availableWidth
        PlasmaComponents.ScrollBar.horizontal.policy: PlasmaComponents.ScrollBar.AlwaysOff
        ListView {
            model: page.app.rooms
            clip: true
            delegate: PlasmaComponents.ItemDelegate {
                required property var modelData
                width: ListView.view.width
                onClicked: page.app.loadRoom(modelData.id)
                contentItem: RowLayout {
                    spacing: Kirigami.Units.largeSpacing
                    Kirigami.Icon { source: "dialog-messages"; Layout.preferredWidth: Kirigami.Units.iconSizes.smallMedium; Layout.preferredHeight: Kirigami.Units.iconSizes.smallMedium }
                    PlasmaComponents.Label { text: modelData.title; Layout.fillWidth: true; elide: Text.ElideRight; font.weight: modelData.unread ? Font.DemiBold : Font.Normal; textFormat: Text.PlainText }
                    Badge { visible: !!modelData.unread; text: modelData.unread || "" }
                    Kirigami.Icon { source: "go-next-symbolic"; opacity: 0.5; Layout.preferredWidth: Kirigami.Units.iconSizes.small; Layout.preferredHeight: Kirigami.Units.iconSizes.small }
                }
            }
            PlasmaExtras.PlaceholderMessage {
                anchors.centerIn: parent
                width: parent.width - Kirigami.Units.gridUnit * 4
                visible: parent.count === 0
                iconName: "dialog-messages"
                text: i18n("No rooms yet")
            }
        }
    }

    ColumnLayout {
        anchors.fill: parent
        visible: !!page.app.roomId
        spacing: Kirigami.Units.smallSpacing
        RowLayout {
            PlasmaComponents.ToolButton { icon.name: "go-previous"; Accessible.name: i18n("All rooms"); enabled: !page.sending; onClicked: page.app.closeRoom() }
            PlasmaExtras.Heading { level: 4; text: page.room ? page.room.title : ""; Layout.fillWidth: true; elide: Text.ElideRight; textFormat: Text.PlainText }
        }
        PlasmaComponents.ScrollView {
            Layout.fillWidth: true
            Layout.fillHeight: true
            contentWidth: availableWidth
            PlasmaComponents.ScrollBar.horizontal.policy: PlasmaComponents.ScrollBar.AlwaysOff
            ListView {
                id: messages
                clip: true
                model: page.app.events
                spacing: Kirigami.Units.largeSpacing
                onCountChanged: positionViewAtEnd()
                delegate: ColumnLayout {
                    id: message
                    required property var modelData
                    readonly property bool own: String(modelData.actor || "").startsWith("admin:")
                    width: ListView.view.width
                    spacing: Math.round(Kirigami.Units.smallSpacing / 2)
                    PlasmaComponents.Label {
                        Layout.alignment: message.own ? Qt.AlignRight : Qt.AlignLeft
                        font: Kirigami.Theme.smallFont
                        opacity: 0.7
                        textFormat: Text.PlainText
                        text: [message.modelData.name || message.modelData.actor, Format.ago(message.modelData.created_at, page.app.now) || i18n("now")].join("  ·  ")
                    }
                    Rectangle {
                        Layout.alignment: message.own ? Qt.AlignRight : Qt.AlignLeft
                        Layout.preferredWidth: Math.min(body.implicitWidth + Kirigami.Units.largeSpacing * 2, message.width * 0.88)
                        implicitHeight: body.implicitHeight + Kirigami.Units.largeSpacing * 1.5
                        radius: Kirigami.Units.cornerRadius * 2
                        color: message.own ? Qt.alpha(Kirigami.Theme.highlightColor, 0.22) : Qt.alpha(Kirigami.Theme.textColor, 0.07)
                        // Agents write this text: never as rich text, which could load remote pictures.
                        PlasmaComponents.Label {
                            id: body
                            anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; margins: Kirigami.Units.largeSpacing }
                            text: message.modelData.content
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                        }
                    }
                }
            }
        }
        PlasmaComponents.Label { visible: page.sendError !== ""; Layout.fillWidth: true; wrapMode: Text.Wrap; color: Kirigami.Theme.negativeTextColor; text: page.sendError }
        RowLayout {
            enabled: !page.sending
            PlasmaComponents.TextField {
                id: input
                Layout.fillWidth: true
                placeholderText: i18n("Message to the room")
                onTextEdited: {
                    page.sendError = ""
                    if (page.app.roomId) page.drafts[page.app.roomId] = { text: text, id: page.app.uuid(), error: "" }
                }
                onAccepted: page.send()
            }
            PlasmaComponents.Button { icon.name: "document-send"; Accessible.name: i18n("Send message"); enabled: input.text.trim() !== ""; onClicked: page.send() }
        }
    }
}
