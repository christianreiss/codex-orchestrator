import QtQuick
import org.kde.kirigami as Kirigami
import org.kde.plasma.components as PlasmaComponents

Rectangle {
    property alias text: label.text
    property color tone: Kirigami.Theme.highlightColor
    implicitHeight: Math.round(Kirigami.Units.gridUnit * 0.95)
    implicitWidth: Math.max(implicitHeight, label.implicitWidth + Kirigami.Units.smallSpacing * 2)
    radius: height / 2
    color: tone
    PlasmaComponents.Label {
        id: label
        anchors.centerIn: parent
        color: Kirigami.Theme.highlightedTextColor
        font.pixelSize: Math.round(parent.height * 0.72)
        font.weight: Font.DemiBold
    }
}
