package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Oldest cloudflared we have tested against. Older ones get a warning only.
const minCloudflaredYear = 2025

func cloudflaredName() string {
	if runtime.GOOS == "windows" {
		return "cloudflared.exe"
	}
	return "cloudflared"
}

// findCloudflared looks in PATH first, then next to this executable (spec/network.md §4.3).
func findCloudflared() (string, error) {
	if p, err := exec.LookPath("cloudflared"); err == nil {
		return p, nil
	}
	if self, err := os.Executable(); err == nil {
		p := filepath.Join(filepath.Dir(self), cloudflaredName())
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p, nil
		}
	}
	return "", fail(exitNoCloudflared, "cloudflared not found in PATH or next to basalt-connect.\n\n%s", installHint())
}

func installHint() string {
	const rel = "https://github.com/cloudflare/cloudflared/releases/latest"
	switch runtime.GOOS {
	case "windows":
		return "Install it with one of:\n" +
			"  winget install --id Cloudflare.cloudflared\n" +
			"  or download cloudflared-windows-amd64.exe from " + rel + ",\n" +
			"  rename it to cloudflared.exe and put it in PATH or next to basalt-connect.exe\n" +
			"  (Windows on ARM: use the amd64 build, it runs under emulation)"
	case "darwin":
		return "Install it with one of:\n" +
			"  brew install cloudflared\n" +
			"  or download cloudflared-darwin-<arch>.tgz from " + rel + " and put cloudflared in PATH"
	default:
		return "Install it with one of:\n" +
			"  the .deb or .rpm package from " + rel + "\n" +
			"  or the single binary cloudflared-linux-<arch> from the same page, renamed to cloudflared, in PATH"
	}
}

var cfVersionRe = regexp.MustCompile(`cloudflared version (\d{4})\.(\d+)\.(\d+)`)

// cloudflaredVersion returns the version string and whether it is older than tested.
func cloudflaredVersion(path string) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, "--version").CombinedOutput()
	if err != nil {
		return "unknown", false
	}
	line := strings.TrimSpace(strings.SplitN(string(out), "\n", 2)[0])
	m := cfVersionRe.FindStringSubmatch(line)
	if m == nil {
		return line, false
	}
	year, _ := strconv.Atoi(m[1])
	return m[1] + "." + m[2] + "." + m[3], year < minCloudflaredYear
}
