package agentbus

import "errors"

func freezeDaemonProcess(int) (func(), error) {
	return nil, errors.New("the host daemon requires Linux")
}
