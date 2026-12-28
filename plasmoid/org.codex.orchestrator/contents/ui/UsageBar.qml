import QtQuick
import org.kde.kirigami as Kirigami

// One solid bar. `value` below 0: no reading, so only an outline, which never looks like 0 %.
Rectangle {
    id: bar
    property real value: -1
    property color fill: Kirigami.Theme.highlightColor
    readonly property bool known: value >= 0

    implicitHeight: Math.round(Kirigami.Units.gridUnit * 0.5)
    radius: height / 2
    color: known ? Qt.alpha(Kirigami.Theme.textColor, 0.13) : "transparent"
    border.width: known ? 0 : 1
    border.color: Qt.alpha(Kirigami.Theme.textColor, 0.25)
    Rectangle {
        visible: bar.known && bar.value > 0
        height: parent.height
        radius: parent.radius
        width: Math.max(height, parent.width * Math.min(1, bar.value / 100))
        color: bar.fill
        Behavior on width { NumberAnimation { duration: Kirigami.Units.longDuration; easing.type: Easing.OutCubic } }
    }
}
