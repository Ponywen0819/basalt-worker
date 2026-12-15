// basalt-connect opens an authenticated local tunnel to a basalt server that sits
// behind Cloudflare Access (spec/network.md §4). It drives an external cloudflared:
//
//	cloudflared access login https://<host>               (Google login in a browser)
//	cloudflared access tcp --hostname <host> --url 127.0.0.1:<port>
//
// The binary carries no credentials. The Access token is obtained by the user's own
// login and stays in ~/.cloudflared, where cloudflared keeps it.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// Defaults can be overridden at build time:
//
//	go build -ldflags "-X main.defaultHost=example.com -X main.defaultPort=18080 -X main.version=v0.1.0"
var (
	version     = "dev"
	defaultHost = "basalt.ponygames.net"
	defaultPort = "18080"
)

// Exit codes, so scripts and hooks can tell the cases apart.
const (
	exitOK            = 0
	exitError         = 1
	exitLoginNeeded   = 2
	exitPortBusy      = 3
	exitNoCloudflared = 4
	exitUsage         = 64
)

// The local listener is always loopback-only (spec/network.md §4.2). There is
// deliberately no flag to change it.
const listenAddr = "127.0.0.1"

// Warn when the token has less than this left (spec/network.md §4.3).
const renewWarnDays = 3

type config struct {
	host  string
	port  int
	force bool // login only: replace the token even if it is still valid
}

func (c config) localAddr() string { return fmt.Sprintf("%s:%d", listenAddr, c.port) }
func (c config) appURL() string    { return "https://" + c.host }
func (c config) baseURL() string   { return fmt.Sprintf("http://%s/v1", c.localAddr()) }

// exitErr carries an exit code together with a message for the user.
type exitErr struct {
	code int
	msg  string
}

func (e *exitErr) Error() string { return e.msg }

func fail(code int, format string, a ...any) error {
	return &exitErr{code: code, msg: fmt.Sprintf(format, a...)}
}

const usage = `basalt-connect %s - local tunnel to a basalt server behind Cloudflare Access

Usage:
  basalt-connect [flags]            log in if needed, then forward in the foreground (Ctrl+C to stop)
  basalt-connect login  [flags]     log in only (opens a browser); --force replaces a valid token
  basalt-connect start  [flags]     start the forwarder in the background and return
  basalt-connect ensure [flags]     start in the background if needed; never opens a browser
  basalt-connect stop               stop the background forwarder
  basalt-connect status [flags]     token expiry, forwarder, server health
  basalt-connect logout [flags]     stop the forwarder and delete the local Access tokens
  basalt-connect version            versions of basalt-connect and cloudflared

Flags:
  --host NAME   server hostname   (env BASALT_HOST, default %s)
  --port N      local port        (env BASALT_PORT, default %s)

The forwarder listens on 127.0.0.1 only. Point OpenAI-compatible clients at
http://127.0.0.1:<port>/v1 with the basalt API key.

Exit codes: 0 ok, 1 error, 2 login needed, 3 port busy, 4 cloudflared missing.
`

func main() {
	err := run(os.Args[1:], os.Stdout, os.Stderr)
	if err == nil {
		return
	}
	var ee *exitErr
	if errors.As(err, &ee) {
		if ee.msg != "" {
			fmt.Fprintln(os.Stderr, "basalt-connect:", ee.msg)
		}
		os.Exit(ee.code)
	}
	fmt.Fprintln(os.Stderr, "basalt-connect:", err)
	os.Exit(exitError)
}

func run(args []string, stdout, stderr io.Writer) error {
	cmd := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	switch cmd {
	case "help":
		fmt.Fprintf(stdout, usage, version, defaultHost, defaultPort)
		return nil
	case "version":
		return cmdVersion(stdout)
	}

	cfg, err := parseConfig(cmd, args, stderr)
	if err != nil {
		return err
	}
	switch cmd {
	case "":
		return cmdForeground(cfg, stdout, stderr)
	case "login":
		return cmdLogin(cfg, stdout, stderr)
	case "start":
		return cmdStart(cfg, stdout)
	case "ensure":
		return cmdEnsure(cfg, stdout)
	case "stop":
		return cmdStop(stdout)
	case "status":
		return cmdStatus(cfg, stdout)
	case "logout":
		return cmdLogout(cfg, stdout)
	default:
		fmt.Fprintf(stderr, usage, version, defaultHost, defaultPort)
		return fail(exitUsage, "unknown command %q", cmd)
	}
}

// parseConfig applies flags > environment > build-time defaults (spec/network.md §4.2).
func parseConfig(cmd string, args []string, stderr io.Writer) (config, error) {
	name := "basalt-connect"
	if cmd != "" {
		name += " " + cmd
	}
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(stderr)
	host := fs.String("host", envOr("BASALT_HOST", defaultHost), "server hostname")
	port := fs.String("port", envOr("BASALT_PORT", defaultPort), "local port")
	force := new(bool)
	if cmd == "login" {
		fs.BoolVar(force, "force", false, "get a new token even if the current one is still valid")
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return config{}, fail(exitOK, "")
		}
		return config{}, fail(exitUsage, "%v", err)
	}
	if fs.NArg() > 0 {
		return config{}, fail(exitUsage, "unexpected argument %q", fs.Arg(0))
	}
	cfg, err := newConfig(*host, *port)
	cfg.force = *force
	return cfg, err
}

var hostRe = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$`)

func newConfig(host, port string) (config, error) {
	host = strings.ToLower(strings.TrimSpace(host))
	if !hostRe.MatchString(host) {
		return config{}, fail(exitUsage, "invalid host %q", host)
	}
	p, err := strconv.Atoi(strings.TrimSpace(port))
	if err != nil || p < 1 || p > 65535 {
		return config{}, fail(exitUsage, "invalid port %q", port)
	}
	return config{host: host, port: p}, nil
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}
