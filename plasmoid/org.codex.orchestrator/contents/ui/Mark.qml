import QtQuick
import QtQuick.Shapes
import org.kde.kirigami as Kirigami

// The Iris mark in one ink, two bands instead of five. Drawn, not an icon file, so it always has the
// panel's colour, light or dark.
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
            strokeColor: mark.color; strokeWidth: 2.3; fillColor: "transparent"; capStyle: ShapePath.RoundCap; joinStyle: ShapePath.RoundJoin
            PathSvg { path: "M2.01 12.22a8.99 8.99 0 0 1 17.98 0M6.04 12.22a4.96 4.96 0 0 1 9.91 0M5.46 16.75a7.73 7.73 0 0 0 11.09 0" }
        }
        ShapePath {
            strokeColor: "transparent"; strokeWidth: 0; fillColor: mark.color
            PathSvg { path: "M9.07 12.13a1.93 1.93 0 1 0 3.86 0a1.93 1.93 0 1 0 -3.86 0Z" }
        }
    }
}
