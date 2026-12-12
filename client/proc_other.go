//go:build !linux

package main

import "syscall"

// No portable parent-death signal outside Linux. The foreground forwarder is
// still stopped on Ctrl+C, SIGTERM and terminal close; only a hard kill of
// basalt-connect can leave it running.
func foregroundAttrs() *syscall.SysProcAttr { return nil }

// Without /proc we cannot cheaply check the executable name. Callers also
// require the recorded port to be listening before they signal the PID.
func looksLikeCloudflared(pid int) bool { return true }
