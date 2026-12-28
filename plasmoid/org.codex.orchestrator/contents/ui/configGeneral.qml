import QtQuick
import QtQuick.Controls as QQC2
import org.kde.kirigami as Kirigami
import "Format.js" as Format

Kirigami.FormLayout {
    property int cfg_approveMinutes
    property int cfg_approveMinutesDefault
    property alias cfg_pollSeconds: poll.value
    property int cfg_pollSecondsDefault

    QQC2.ComboBox {
        Kirigami.FormData.label: i18n("Usual length of access:")
        // A value from an older version that is not offered stays in the list until another is chosen.
        readonly property var minutes: [...new Set([0, ...Format.durations(480), cfg_approveMinutes])].sort((a, b) => a - b)
        model: minutes.map(m => m ? Format.duration(m) : i18n("As in the console"))
        currentIndex: minutes.indexOf(cfg_approveMinutes)
        onActivated: index => cfg_approveMinutes = minutes[index]
    }
    QQC2.SpinBox {
        id: poll
        Kirigami.FormData.label: i18n("Refresh every:")
        from: 5
        to: 300
        textFromValue: value => i18n("%1 seconds", value)
        valueFromText: text => parseInt(text)
    }
}
