//go:build !windows

package main

import (
	"errors"
	"os"
	"syscall"
)

// detachAttrs puts the background forwarder in its own session, so it survives
// the terminal (or hook) that started it.
func detachAttrs() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setsid: true}
}

func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// terminate asks the process to exit; callers escalate to Kill after a timeout.
func terminate(p *os.Process) error {
	return p.Signal(syscall.SIGTERM)
}

// stopSignals end the foreground forwarder: Ctrl+C, kill, terminal closed.
var stopSignals = []os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP}
