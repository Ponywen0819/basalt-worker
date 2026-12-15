//go:build linux

package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// foregroundAttrs makes the kernel stop cloudflared if basalt-connect itself is
// killed hard (SIGKILL), so no orphan keeps the port open (spec/network.md §4.3).
func foregroundAttrs() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}
}

// looksLikeCloudflared guards against PID reuse: only signal a process whose
// executable name is cloudflared.
func looksLikeCloudflared(pid int) bool {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return false
	}
	argv0 := b
	if i := bytes.IndexByte(b, 0); i >= 0 {
		argv0 = b[:i]
	}
	return filepath.Base(string(argv0)) == "cloudflared"
}
