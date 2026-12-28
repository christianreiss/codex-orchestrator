import QtQuick
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.components as PlasmaComponents
import org.kde.plasma.extras as PlasmaExtras

ColumnLayout {
    id: page
    required property var app
    // A bare code does not name its server; the JSON from the console does.
    readonly property bool needsServer: input.text.trim() !== "" && !input.text.trim().startsWith("{")
    property string message: ""
    spacing: Kirigami.Units.largeSpacing
    function submit() {
        app.pair(input.text, server.text, "KDE Plasma", (ok, msg, spent) => {
            message = ok ? "" : msg
            if (ok || spent) input.text = ""
        })
    }

    Item { Layout.fillHeight: true }
    Mark { color: Kirigami.Theme.highlightColor; Layout.alignment: Qt.AlignHCenter; Layout.preferredWidth: Kirigami.Units.iconSizes.huge; Layout.preferredHeight: Kirigami.Units.iconSizes.huge }
    PlasmaExtras.Heading { level: 2; text: i18n("Connect this widget"); Layout.fillWidth: true; horizontalAlignment: Text.AlignHCenter }
    PlasmaComponents.Label {
        Layout.fillWidth: true
        horizontalAlignment: Text.AlignHCenter
        wrapMode: Text.Wrap
        opacity: 0.8
        text: i18n("In the console, open My account → Companion devices, create a pairing code and paste it here.")
    }
    PlasmaComponents.Button {
        visible: page.app.consoleUrl !== ""
        Layout.alignment: Qt.AlignHCenter
        text: i18n("Open the console")
        icon.name: "internet-services"
        onClicked: page.app.openConsole("/admin/account")
    }
    PlasmaComponents.TextField { id: input; Layout.fillWidth: true; echoMode: TextInput.Password; placeholderText: i18n("Pairing code"); onAccepted: page.submit() }
    PlasmaComponents.TextField { id: server; Layout.fillWidth: true; visible: page.needsServer; placeholderText: i18n("Server, for example https://orchestrator.example.org"); text: page.app.consoleUrl; onAccepted: page.submit() }
    PlasmaComponents.Button {
        Layout.fillWidth: true
        highlighted: true
        text: page.app.pairing ? i18n("Connecting…") : i18n("Connect")
        enabled: input.text.trim() !== "" && page.app.secretLoaded && !page.app.pairing && !page.app.disconnecting
        onClicked: page.submit()
    }
    PlasmaComponents.Label {
        Layout.fillWidth: true
        visible: text !== ""
        horizontalAlignment: Text.AlignHCenter
        wrapMode: Text.Wrap
        color: Kirigami.Theme.negativeTextColor
        text: page.message || page.app.error
    }
    Item { Layout.fillHeight: true }
}
