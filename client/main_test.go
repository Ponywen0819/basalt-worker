package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeJWT builds an unsigned token with the given claims. Only the payload is read.
func fakeJWT(t *testing.T, claims map[string]any) string {
	t.Helper()
	b, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	enc := base64.RawURLEncoding.EncodeToString
	return enc([]byte(`{"alg":"none"}`)) + "." + enc(b) + ".sig"
}

// withHome points the home directory (and so ~/.cloudflared) at a temp dir.
func withHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("BASALT_CONNECT_STATE_DIR", filepath.Join(home, "state"))
	dir := filepath.Join(home, ".cloudflared")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestNewConfig(t *testing.T) {
	cases := []struct {
		host, port string
		ok         bool
	}{
		{"basalt.example.com", "18080", true},
		{"Basalt.Example.COM ", " 1", true},
		{"localhost", "18080", false}, // needs a dot
		{"bad host.com", "18080", false},
		{"-x.com", "18080", false},
		{"a.com/../b", "18080", false},
		{"a.com", "0", false},
		{"a.com", "65536", false},
		{"a.com", "http", false},
	}
	for _, c := range cases {
		_, err := newConfig(c.host, c.port)
		if (err == nil) != c.ok {
			t.Errorf("newConfig(%q, %q) err=%v, want ok=%v", c.host, c.port, err, c.ok)
		}
	}
	cfg, _ := newConfig("Basalt.Example.COM", "18080")
	if cfg.host != "basalt.example.com" || cfg.baseURL() != "http://127.0.0.1:18080/v1" {
		t.Errorf("got host %q baseURL %q", cfg.host, cfg.baseURL())
	}
}

func TestConfigPrecedence(t *testing.T) {
	t.Setenv("BASALT_HOST", "env.example.com")
	t.Setenv("BASALT_PORT", "19000")
	var buf bytes.Buffer
	cfg, err := parseConfig("status", nil, &buf)
	if err != nil || cfg.host != "env.example.com" || cfg.port != 19000 {
		t.Fatalf("env: %+v %v", cfg, err)
	}
	cfg, err = parseConfig("status", []string{"--host", "flag.example.com", "--port", "19001"}, &buf)
	if err != nil || cfg.host != "flag.example.com" || cfg.port != 19001 {
		t.Fatalf("flag: %+v %v", cfg, err)
	}
	if _, err := parseConfig("status", []string{"--force"}, &buf); err == nil {
		t.Fatal("--force must only exist for login")
	}
	cfg, err = parseConfig("login", []string{"--force"}, &buf)
	if err != nil || !cfg.force {
		t.Fatalf("login --force: %+v %v", cfg, err)
	}
}

func TestNoBindAllFlag(t *testing.T) {
	var buf bytes.Buffer
	for _, f := range []string{"--bind", "--listen", "--addr"} {
		if _, err := parseConfig("", []string{f, "0.0.0.0"}, &buf); err == nil {
			t.Errorf("%s accepted; the listener must stay on 127.0.0.1", f)
		}
	}
	cfg, _ := newConfig("a.example.com", "18080")
	if !strings.HasPrefix(cfg.localAddr(), "127.0.0.1:") {
		t.Errorf("localAddr = %q", cfg.localAddr())
	}
}

func TestCheckToken(t *testing.T) {
	dir := withHome(t)
	now := time.Now()
	host := "basalt.example.com"

	ts, err := checkToken(host, now)
	if err != nil || ts.tok != nil || ts.valid {
		t.Fatalf("no token: %+v %v", ts, err)
	}

	// An expired token and a valid one for the same host: the later one wins.
	writeFile(t, filepath.Join(dir, host+"-aaa-token"), fakeJWT(t, map[string]any{"exp": now.Add(-time.Hour).Unix(), "email": "old@example.com"}))
	writeFile(t, filepath.Join(dir, host+"-bbb-token"), fakeJWT(t, map[string]any{"exp": now.Add(10 * 24 * time.Hour).Unix(), "email": "me@example.com", "iss": "https://team.cloudflareaccess.com"}))
	writeFile(t, filepath.Join(dir, host+"-bbb-token.url"), "https://example.com/not-a-jwt")
	// Other hosts and junk are ignored.
	writeFile(t, filepath.Join(dir, "other.example.com-ccc-token"), fakeJWT(t, map[string]any{"exp": now.Add(99 * 24 * time.Hour).Unix()}))
	writeFile(t, filepath.Join(dir, host+"-ddd-token"), "garbage")

	ts, err = checkToken(host, now)
	if err != nil || !ts.valid || ts.tok.email != "me@example.com" {
		t.Fatalf("valid: %+v %v", ts, err)
	}
	if teamHost(ts.tok.issuer) != "team.cloudflareaccess.com" {
		t.Errorf("teamHost = %q", teamHost(ts.tok.issuer))
	}

	// Within the slack it counts as expired.
	ts, _ = checkToken(host, now.Add(10*24*time.Hour-30*time.Second))
	if ts.valid {
		t.Error("token inside expiry slack should be invalid")
	}
}

func TestRemoveAppTokensKeepsTunnelFiles(t *testing.T) {
	dir := withHome(t)
	host := "basalt.example.com"
	exp := time.Now().Add(time.Hour).Unix()
	keep := []string{
		"783d5f07-01f6-4375-9ae9-1a7bb58536a0.json",
		"cert.pem",
		"team.cloudflareaccess.com-jwks",
		"other.example.com-ccc-token",
		"otherteam.cloudflareaccess.com-org-token",
	}
	for _, f := range keep {
		writeFile(t, filepath.Join(dir, f), "x")
	}
	writeFile(t, filepath.Join(dir, host+"-aud1-token"), fakeJWT(t, map[string]any{"exp": exp, "iss": "https://team.cloudflareaccess.com"}))
	writeFile(t, filepath.Join(dir, host+"-aud1-token.url"), "u")
	writeFile(t, filepath.Join(dir, "team.cloudflareaccess.com-org-token"), "x")

	// Renewal (removed == nil) keeps the org session.
	if err := removeAppTokens(host, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "team.cloudflareaccess.com-org-token")); err != nil {
		t.Error("renewal must keep the org token")
	}

	// Full logout removes the org token too.
	writeFile(t, filepath.Join(dir, host+"-aud1-token"), fakeJWT(t, map[string]any{"exp": exp, "iss": "https://team.cloudflareaccess.com"}))
	var removed []string
	if err := removeAppTokens(host, &removed); err != nil {
		t.Fatal(err)
	}
	if len(removed) != 2 {
		t.Errorf("removed %v, want app token + org token", removed)
	}
	for _, f := range []string{host + "-aud1-token", host + "-aud1-token.url", "team.cloudflareaccess.com-org-token"} {
		if _, err := os.Stat(filepath.Join(dir, f)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s should be gone", f)
		}
	}
	for _, f := range keep {
		if _, err := os.Stat(filepath.Join(dir, f)); err != nil {
			t.Errorf("%s must be kept: %v", f, err)
		}
	}
}

func TestEnsureWithoutLoginReturnsFast(t *testing.T) {
	withHome(t)
	if _, err := findCloudflared(); err != nil {
		t.Skip("cloudflared not installed")
	}
	cfg, _ := newConfig("basalt.example.com", "18999")
	start := time.Now()
	err := cmdEnsure(cfg, &bytes.Buffer{})
	var ee *exitErr
	if !errors.As(err, &ee) || ee.code != exitLoginNeeded {
		t.Fatalf("err = %v, want exit code %d", err, exitLoginNeeded)
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("ensure took %s, must return within 5s", d)
	}
}

func TestStaleStateIsCleared(t *testing.T) {
	withHome(t)
	// A PID far above any real one.
	if err := saveState(bgState{PID: 1 << 30, Host: "a.example.com", Port: 18998}); err != nil {
		t.Fatal(err)
	}
	if st, _ := inspectState(); st != nil {
		t.Fatalf("stale state returned: %+v", st)
	}
	if loadState() != nil {
		t.Error("stale state file not removed")
	}
}

func TestFormatLeft(t *testing.T) {
	cases := map[time.Duration]string{
		-time.Second:                  "expired",
		90 * time.Minute:              "1h 30m left",
		30*24*time.Hour + 5*time.Hour: "30d 5h left",
	}
	for d, want := range cases {
		if got := formatLeft(d); got != want {
			t.Errorf("formatLeft(%s) = %q, want %q", d, got, want)
		}
	}
}
