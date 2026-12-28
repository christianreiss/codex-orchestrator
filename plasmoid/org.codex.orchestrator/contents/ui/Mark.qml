import QtQuick
import QtQuick.Shapes
import org.kde.kirigami as Kirigami

// The orchestrator's mark. Drawn, not an icon file, so it always has the panel's colour, light or dark.
Item {
    id: mark
    property color color: Kirigami.Theme.textColor
    implicitWidth: Kirigami.Units.iconSizes.medium
    implicitHeight: implicitWidth
    Shape {
        anchors.centerIn: parent
        width: 22; height: 22
        scale: Math.min(mark.width, mark.height) / 22
        preferredRendererType: Shape.CurveRenderer
        ShapePath {
            strokeColor: mark.color; strokeWidth: 1.6; fillColor: "transparent"; capStyle: ShapePath.RoundCap; joinStyle: ShapePath.RoundJoin
            PathSvg { path: "M5.5 11h3.1c2.4 0 3-5 5.4-5H17M8.6 11c2.4 0 3 5 5.4 5H17" }
        }
        ShapePath {
            strokeColor: "transparent"; strokeWidth: 0; fillColor: mark.color
            PathSvg { path: "M4.6 8.2 7.4 11 4.6 13.8 1.8 11ZM15.9 6a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0-4.2 0ZM15.9 16a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0-4.2 0Z" }
        }
    }
}
