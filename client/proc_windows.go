//go:build windows

package main

import (
	"os"
	"syscall"
)

const (
	createNewProcessGroup          = 0x00000200
	detachedProcess                = 0x00000008
	processQueryLimitedInformation = 0x1000
	stillActive                    = 259
)

// detachAttrs starts the background forwarder without a console and outside our
// process group, so closing the window or pressing Ctrl+C here does not stop it.
func detachAttrs() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		CreationFlags: createNewProcessGroup | detachedProcess,
		HideWindow:    true,
	}
}

func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, uint32(pid))
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(h)
	var code uint32
	if err := syscall.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == stillActive
}

// terminate: Windows has no SIGTERM for console programs we do not share a
// console with, so this kills outright. cloudflared keeps no state to flush.
func terminate(p *os.Process) error {
	return p.Kill()
}

// On Windows, closing the console window, logoff and shutdown arrive as SIGTERM.
var stopSignals = []os.Signal{os.Interrupt, syscall.SIGTERM}
