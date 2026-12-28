import QtQuick
import QtQuick.Layouts
import org.kde.kirigami as Kirigami

// A quiet raised surface; `accent` marks one that waits for an answer.
Rectangle {
    id: card
    default property alias content: body.data
    property bool accent: false

    Layout.fillWidth: true
    implicitHeight: body.implicitHeight + Kirigami.Units.largeSpacing * 2
    radius: Kirigami.Units.cornerRadius * 1.5
    color: accent ? Qt.alpha(Kirigami.Theme.neutralTextColor, 0.12) : Qt.alpha(Kirigami.Theme.textColor, 0.05)
    border.width: 1
    border.color: accent ? Qt.alpha(Kirigami.Theme.neutralTextColor, 0.45) : Qt.alpha(Kirigami.Theme.textColor, 0.09)
    ColumnLayout {
        id: body
        anchors { fill: parent; margins: Kirigami.Units.largeSpacing }
        spacing: Kirigami.Units.smallSpacing
    }
}
