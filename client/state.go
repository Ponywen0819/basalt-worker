package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"time"
)

// bgState records the background forwarder (spec/network.md §4.3).
type bgState struct {
	PID     int       `json:"pid"`
	Host    string    `json:"host"`
	Port    int       `json:"port"`
	Started time.Time `json:"started"`
	Log     string    `json:"log"`
}

func stateDir() (string, error) {
	if d := os.Getenv("BASALT_CONNECT_STATE_DIR"); d != "" { // for tests
		return d, os.MkdirAll(d, 0o700)
	}
	base, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	d := filepath.Join(base, "basalt-connect")
	return d, os.MkdirAll(d, 0o700)
}

func statePath() (string, error) {
	d, err := stateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "forwarder.json"), nil
}

func logPath() (string, error) {
	d, err := stateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "forwarder.log"), nil
}

// loadState returns nil when there is no state file or it is unreadable.
func loadState() *bgState {
	p, err := statePath()
	if err != nil {
		return nil
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var st bgState
	if json.Unmarshal(b, &st) != nil || st.PID <= 0 {
		return nil
	}
	return &st
}

func saveState(st bgState) error {
	p, err := statePath()
	if err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

func clearState() {
	if p, err := statePath(); err == nil {
		_ = os.Remove(p)
	}
}

// inspectState looks at the recorded background forwarder. It removes a stale
// state file (process gone, or the PID now belongs to something else) and
// returns nil. Otherwise it returns the state and whether the port is listening.
func inspectState() (st *bgState, listening bool) {
	st = loadState()
	if st == nil {
		return nil, false
	}
	if !pidAlive(st.PID) || !looksLikeCloudflared(st.PID) {
		clearState()
		return nil, false
	}
	return st, portListening(st.Port)
}

func portListening(port int) bool {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", listenAddr, port), 500*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// portFree reports whether we can bind the port ourselves right now.
func portFree(port int) bool {
	l, err := net.Listen("tcp", fmt.Sprintf("%s:%d", listenAddr, port))
	if err != nil {
		return false
	}
	l.Close()
	return true
}

// waitListening polls until the port accepts connections, the process exits
// (exited is closed) or the timeout passes.
func waitListening(port int, exited <-chan struct{}, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if portListening(port) {
			return nil
		}
		select {
		case <-exited:
			return errors.New("cloudflared exited")
		case <-time.After(200 * time.Millisecond):
		}
	}
	return fmt.Errorf("port %d not listening after %s", port, timeout)
}
