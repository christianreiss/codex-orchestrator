import QtQuick
import org.kde.kirigami as Kirigami

// The mark in the panel's own colour. A number: requests wait. A green dot: access is open somewhere.
MouseArea {
    id: compact
    required property var app
    hoverEnabled: true
    onClicked: app.toggle()
    Mark {
        id: mark
        anchors.centerIn: parent
        width: Math.min(parent.width, parent.height); height: width
        color: compact.containsMouse ? Kirigami.Theme.highlightColor : Kirigami.Theme.textColor
        opacity: compact.app.paired && compact.app.online ? 1 : 0.45
    }
    Badge {
        visible: compact.app.pending > 0
        anchors { right: mark.right; top: mark.top }
        height: Math.max(Kirigami.Units.gridUnit * 0.75, mark.height * 0.48)
        width: Math.max(height, implicitWidth)
        tone: Kirigami.Theme.negativeTextColor
        text: compact.app.pending
    }
    Rectangle {
        visible: compact.app.pending === 0 && compact.app.openWindows > 0
        anchors { right: mark.right; bottom: mark.bottom }
        width: Math.max(6, Math.round(mark.width * 0.28)); height: width; radius: width / 2
        color: Kirigami.Theme.positiveTextColor
        border.width: 1
        border.color: Kirigami.Theme.backgroundColor
    }
}
