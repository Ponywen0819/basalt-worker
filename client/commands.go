package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	listenTimeout = 8 * time.Second
	stopTimeout   = 5 * time.Second
)

func loginNeeded(cfg config, ts tokenState) error {
	why := "no Access login found"
	if ts.tok != nil {
		why = "Access login expired"
	}
	return fail(exitLoginNeeded, "%s for %s. Run: basalt-connect login", why, cfg.host)
}

func warnRenew(w io.Writer, ts tokenState) {
	if ts.valid && ts.left < renewWarnDays*24*time.Hour {
		fmt.Fprintf(w, "note: Access login expires in %s (%s). After that, run: basalt-connect login\n", formatLeft(ts.left), ts.tok.expires.Local().Format("2006-01-02 15:04"))
	}
}

func warnOldCloudflared(w io.Writer, cf string) {
	if v, old := cloudflaredVersion(cf); old {
		fmt.Fprintf(w, "warning: cloudflared %s is old; tested with %d.x or newer\n", v, minCloudflaredYear)
	}
}

// ---- login / logout ----

func cmdLogin(cfg config, stdout, stderr io.Writer) error {
	cf, err := findCloudflared()
	if err != nil {
		return err
	}
	ts, err := checkToken(cfg.host, time.Now())
	if err != nil {
		return err
	}
	if ts.valid && !cfg.force && ts.left >= renewWarnDays*24*time.Hour {
		fmt.Fprintf(stdout, "Already logged in to %s as %s (%s). Use --force to get a new token anyway.\n", cfg.host, ts.tok.email, formatLeft(ts.left))
		return nil
	}
	return doLogin(cfg, cf, ts, stdout, stderr)
}

// doLogin runs the browser login. An existing app token is removed first,
// otherwise cloudflared would just hand back the old one instead of renewing.
func doLogin(cfg config, cf string, ts tokenState, stdout, stderr io.Writer) error {
	if ts.tok != nil {
		if err := removeAppTokens(cfg.host, nil); err != nil {
			return err
		}
	}
	fmt.Fprintf(stdout, "Opening a browser to log in to %s ...\n", cfg.host)
	c := exec.Command(cf, "access", "login", cfg.appURL())
	c.Stdin, c.Stdout, c.Stderr = os.Stdin, stdout, stderr
	if err := c.Run(); err != nil {
		return fail(exitError, "cloudflared login failed: %v", err)
	}
	after, err := checkToken(cfg.host, time.Now())
	if err != nil {
		return err
	}
	if !after.valid {
		return fail(exitError, "login finished but no valid token was saved for %s", cfg.host)
	}
	fmt.Fprintf(stdout, "Logged in to %s as %s (%s).\n", cfg.host, after.tok.email, formatLeft(after.left))
	return nil
}

func cmdLogout(cfg config, stdout io.Writer) error {
	if st, _ := inspectState(); st != nil && st.Host == cfg.host {
		if err := stopForwarder(st); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Stopped background forwarder (pid %d).\n", st.PID)
	}
	var removed []string
	if err := removeAppTokens(cfg.host, &removed); err != nil {
		return err
	}
	if len(removed) == 0 {
		fmt.Fprintf(stdout, "No Access tokens for %s found.\n", cfg.host)
		return nil
	}
	for _, f := range removed {
		fmt.Fprintf(stdout, "Removed %s\n", f)
	}
	fmt.Fprintln(stdout, "Logged out locally. The server-side session ends when it expires or is revoked in Zero Trust.")
	return nil
}

// removeAppTokens deletes the app token files for host and, if their issuer
// names the team, the team's org token (so the next login asks again). Tunnel
// credentials (<uuid>.json, cert.pem) are never touched.
func removeAppTokens(host string, removed *[]string) error {
	dir, err := cloudflaredDir()
	if err != nil {
		return err
	}
	files, err := appTokenFiles(dir, host)
	if err != nil {
		return err
	}
	teams := map[string]bool{}
	for _, f := range files {
		if t, err := readToken(f); err == nil {
			if team := teamHost(t.issuer); team != "" {
				teams[team] = true
			}
		}
	}
	var targets []string
	for _, f := range files {
		targets = append(targets, f, f+".url")
	}
	if removed != nil { // full logout also drops the org session
		for team := range teams {
			targets = append(targets, filepath.Join(dir, team+"-org-token"))
		}
	}
	for _, f := range targets {
		err := os.Remove(f)
		if err == nil && removed != nil && !strings.HasSuffix(f, ".url") {
			*removed = append(*removed, f)
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove %s: %w", f, err)
		}
	}
	return nil
}

// ---- foreground ----

func cmdForeground(cfg config, stdout, stderr io.Writer) error {
	cf, err := findCloudflared()
	if err != nil {
		return err
	}
	warnOldCloudflared(stderr, cf)
	if st, listening := inspectState(); st != nil && listening && st.Port == cfg.port {
		fmt.Fprintf(stdout, "A background forwarder is already running on %s (pid %d).\n", cfg.localAddr(), st.PID)
		fmt.Fprintf(stdout, "Use %s, or stop it first: basalt-connect stop\n", cfg.baseURL())
		return nil
	}
	ts, err := checkToken(cfg.host, time.Now())
	if err != nil {
		return err
	}
	if !ts.valid {
		if err := doLogin(cfg, cf, ts, stdout, stderr); err != nil {
			return err
		}
		if ts, err = checkToken(cfg.host, time.Now()); err != nil {
			return err
		}
	}
	warnRenew(stdout, ts)
	if !portFree(cfg.port) {
		return fail(exitPortBusy, "%s is already in use. Pick another port with --port", cfg.localAddr())
	}

	c := exec.Command(cf, "access", "tcp", "--hostname", cfg.host, "--url", cfg.localAddr())
	c.Stdout, c.Stderr = stderr, stderr
	c.SysProcAttr = foregroundAttrs()
	if err := c.Start(); err != nil {
		return fmt.Errorf("start cloudflared: %w", err)
	}
	exited := make(chan struct{})
	var waitErr error
	go func() { waitErr = c.Wait(); close(exited) }()

	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, stopSignals...)
	defer signal.Stop(sigs)

	if err := waitListening(cfg.port, exited, listenTimeout); err != nil {
		stopChild(c, exited)
		return fmt.Errorf("forwarder did not come up: %v", err)
	}
	fmt.Fprintf(stdout, "Forwarding %s -> %s (logged in as %s, %s)\n", cfg.localAddr(), cfg.host, ts.tok.email, formatLeft(ts.left))
	fmt.Fprintf(stdout, "OpenAI-compatible base URL: %s\nPress Ctrl+C to stop.\n", cfg.baseURL())

	select {
	case <-sigs:
		fmt.Fprintln(stdout, "\nStopping ...")
		stopChild(c, exited)
		return nil
	case <-exited:
		if waitErr != nil {
			return fmt.Errorf("cloudflared exited: %v", waitErr)
		}
		return fail(exitError, "cloudflared exited")
	}
}

// stopChild ends a cloudflared we started and are waiting on.
func stopChild(c *exec.Cmd, exited <-chan struct{}) {
	if c.Process == nil {
		return
	}
	_ = terminate(c.Process)
	select {
	case <-exited:
	case <-time.After(stopTimeout):
		_ = c.Process.Kill()
		<-exited
	}
}

// ---- background: start / ensure / stop ----

func cmdStart(cfg config, stdout io.Writer) error { return startBackground(cfg, stdout, false) }

// cmdEnsure never opens a browser and never waits on the user (spec/network.md §4.3):
// it is meant for hooks such as Claude Code's SessionStart.
func cmdEnsure(cfg config, stdout io.Writer) error { return startBackground(cfg, stdout, true) }

func startBackground(cfg config, stdout io.Writer, quiet bool) error {
	cf, err := findCloudflared()
	if err != nil {
		return err
	}
	ts, err := checkToken(cfg.host, time.Now())
	if err != nil {
		return err
	}

	if st, listening := inspectState(); st != nil {
		switch {
		case listening && st.Host == cfg.host && st.Port == cfg.port:
			if !ts.valid {
				return loginNeeded(cfg, ts) // running, but requests would fail
			}
			fmt.Fprintf(stdout, "basalt-connect: forwarder already running on %s (pid %d)\n", cfg.localAddr(), st.PID)
			warnRenew(stdout, ts)
			return nil
		case listening:
			return fail(exitPortBusy, "another forwarder is running (%s on 127.0.0.1:%d, pid %d). Run: basalt-connect stop", st.Host, st.Port, st.PID)
		case runtime.GOOS == "linux":
			// cloudflared is alive but not listening: broken, replace it.
			_ = stopForwarder(st)
		default:
			clearState() // cannot confirm the PID is ours; leave it alone
		}
	}

	if !ts.valid {
		return loginNeeded(cfg, ts)
	}
	if !portFree(cfg.port) {
		return fail(exitPortBusy, "%s is already in use. Pick another port with --port", cfg.localAddr())
	}
	if !quiet {
		warnOldCloudflared(stdout, cf)
	}

	lp, err := logPath()
	if err != nil {
		return err
	}
	logf, err := os.OpenFile(lp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer logf.Close()
	fmt.Fprintf(logf, "# basalt-connect %s started %s -> %s at %s\n", version, cfg.localAddr(), cfg.host, time.Now().Format(time.RFC3339))

	c := exec.Command(cf, "access", "tcp", "--hostname", cfg.host, "--url", cfg.localAddr())
	c.Stdout, c.Stderr = logf, logf
	c.SysProcAttr = detachAttrs()
	if err := c.Start(); err != nil {
		return fmt.Errorf("start cloudflared: %w", err)
	}
	exited := make(chan struct{})
	go func() { _ = c.Wait(); close(exited) }()

	if err := waitListening(cfg.port, exited, listenTimeout); err != nil {
		stopChild(c, exited)
		return fail(exitError, "forwarder did not come up (%v). Log: %s", err, lp)
	}
	st := bgState{PID: c.Process.Pid, Host: cfg.host, Port: cfg.port, Started: time.Now(), Log: lp}
	if err := saveState(st); err != nil {
		stopChild(c, exited)
		return fmt.Errorf("save state: %w", err)
	}
	fmt.Fprintf(stdout, "basalt-connect: forwarding %s -> %s in the background (pid %d)\n", cfg.localAddr(), cfg.host, st.PID)
	if !quiet {
		fmt.Fprintf(stdout, "OpenAI-compatible base URL: %s\nLog: %s\nStop with: basalt-connect stop\n", cfg.baseURL(), lp)
	}
	warnRenew(stdout, ts)
	return nil
}

func cmdStop(stdout io.Writer) error {
	st, _ := inspectState()
	if st == nil {
		fmt.Fprintln(stdout, "No background forwarder running.")
		return nil
	}
	if err := stopForwarder(st); err != nil {
		return err
	}
	fmt.Fprintf(stdout, "Stopped background forwarder (pid %d).\n", st.PID)
	return nil
}

// stopForwarder ends a background cloudflared that is not our child.
func stopForwarder(st *bgState) error {
	p, err := os.FindProcess(st.PID)
	if err != nil {
		clearState()
		return nil
	}
	_ = terminate(p)
	deadline := time.Now().Add(stopTimeout)
	for pidAlive(st.PID) && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if pidAlive(st.PID) {
		_ = p.Kill()
		time.Sleep(200 * time.Millisecond)
		if pidAlive(st.PID) {
			return fail(exitError, "could not stop pid %d", st.PID)
		}
	}
	clearState()
	return nil
}

// ---- status / version ----

func cmdStatus(cfg config, stdout io.Writer) error {
	fmt.Fprintf(stdout, "basalt-connect %s (%s/%s)\n", version, runtime.GOOS, runtime.GOARCH)
	fmt.Fprintf(stdout, "server:       %s\n", cfg.host)

	if cf, err := findCloudflared(); err != nil {
		fmt.Fprintf(stdout, "cloudflared:  not found\n")
	} else {
		v, old := cloudflaredVersion(cf)
		note := ""
		if old {
			note = " (old)"
		}
		fmt.Fprintf(stdout, "cloudflared:  %s %s%s\n", cf, v, note)
	}

	ts, err := checkToken(cfg.host, time.Now())
	switch {
	case err != nil:
		fmt.Fprintf(stdout, "login:        error: %v\n", err)
	case ts.tok == nil:
		fmt.Fprintf(stdout, "login:        none (run: basalt-connect login)\n")
	case !ts.valid:
		fmt.Fprintf(stdout, "login:        expired %s (run: basalt-connect login)\n", ts.tok.expires.Local().Format(time.RFC3339))
	default:
		fmt.Fprintf(stdout, "login:        %s, until %s (%s)\n", ts.tok.email, ts.tok.expires.Local().Format("2006-01-02 15:04"), formatLeft(ts.left))
	}

	st, listening := inspectState()
	port := cfg.port
	switch {
	case st == nil:
		fmt.Fprintf(stdout, "forwarder:    not running in the background\n")
	case listening:
		port = st.Port
		fmt.Fprintf(stdout, "forwarder:    pid %d on 127.0.0.1:%d -> %s, since %s\n", st.PID, st.Port, st.Host, st.Started.Local().Format("2006-01-02 15:04"))
	default:
		fmt.Fprintf(stdout, "forwarder:    pid %d alive but 127.0.0.1:%d is not listening\n", st.PID, st.Port)
	}
	if st != nil {
		fmt.Fprintf(stdout, "log:          %s\n", st.Log)
	}

	if !portListening(port) {
		fmt.Fprintf(stdout, "server health: unknown (nothing listening on 127.0.0.1:%d)\n", port)
		return nil
	}
	fmt.Fprintf(stdout, "server health: %s\n", health(port))
	return nil
}

// health asks basalt's /health through the local forwarder. /health needs no API key.
func health(port int) string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://%s:%d/health", listenAddr, port), nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "unreachable: " + err.Error()
	}
	defer resp.Body.Close()
	var h struct {
		Status  string  `json:"status"`
		Model   string  `json:"model"`
		Loaded  bool    `json:"loaded"`
		Loading bool    `json:"loading"`
		Percent float64 `json:"percent"`
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK || json.Unmarshal(body, &h) != nil {
		return fmt.Sprintf("HTTP %d (not a basalt /health reply; Access login may have expired)", resp.StatusCode)
	}
	switch {
	case h.Loaded:
		return fmt.Sprintf("%s, model %s loaded", h.Status, h.Model)
	case h.Loading:
		return fmt.Sprintf("%s, model %s loading %.0f%%", h.Status, h.Model, h.Percent)
	default:
		return fmt.Sprintf("%s, model %s not loaded", h.Status, h.Model)
	}
}

func cmdVersion(stdout io.Writer) error {
	fmt.Fprintf(stdout, "basalt-connect %s (%s/%s, %s)\n", version, runtime.GOOS, runtime.GOARCH, runtime.Version())
	cf, err := findCloudflared()
	if err != nil {
		fmt.Fprintln(stdout, "cloudflared not found")
		return nil
	}
	v, _ := cloudflaredVersion(cf)
	fmt.Fprintf(stdout, "cloudflared %s (%s)\n", v, cf)
	return nil
}
