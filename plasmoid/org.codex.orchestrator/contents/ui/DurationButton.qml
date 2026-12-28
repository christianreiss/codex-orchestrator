import QtQuick
import QtQuick.Layouts
import org.kde.plasma.components as PlasmaComponents
import org.kde.plasma.extras as PlasmaExtras
import "Format.js" as Format

// One press uses the usual length; the arrow beside it offers every other one.
RowLayout {
    id: control
    property int minutes: 60
    property int maxMinutes: 480
    // "%1" is the length, for example "Open for %1".
    property string label: "%1"
    property string iconName: ""
    property bool primary: false
    signal picked(int minutes)

    spacing: 0
    PlasmaComponents.Button {
        text: control.label.arg(Format.duration(control.minutes))
        icon.name: control.iconName
        highlighted: control.primary
        onClicked: control.picked(control.minutes)
    }
    PlasmaComponents.Button {
        id: more
        icon.name: "arrow-down"
        highlighted: control.primary
        checkable: false
        Accessible.name: i18n("Choose another duration")
        PlasmaComponents.ToolTip.text: i18n("Choose another duration")
        PlasmaComponents.ToolTip.visible: hovered
        PlasmaComponents.ToolTip.delay: 700
        onClicked: menu.openRelative()
    }
    PlasmaExtras.Menu {
        id: menu
        visualParent: more
        placement: PlasmaExtras.Menu.BottomPosedLeftAlignedPopup
    }
    Instantiator {
        model: Format.durations(control.maxMinutes)
        delegate: PlasmaExtras.MenuItem {
            required property int modelData
            text: Format.duration(modelData)
            onClicked: control.picked(modelData)
        }
        onObjectAdded: (index, item) => menu.addMenuItem(item)
        onObjectRemoved: (index, item) => menu.removeMenuItem(item)
    }
}
