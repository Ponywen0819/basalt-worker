package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// cloudflared stores Access tokens in ~/.cloudflared:
//
//	<host>-<aud>-token       app token (JWT) for one Access application
//	<host>-<aud>-token.url   the login URL it came from
//	<team-domain>-org-token  org-wide session token (JWT)
//
// We only read the JWT claims to learn the expiry and issuer. The signature is
// not checked: Cloudflare checks it on every request, and the file is the
// user's own.

type tokenInfo struct {
	path    string
	expires time.Time
	issuer  string // e.g. https://team.cloudflareaccess.com
	email   string
}

func cloudflaredDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cloudflared"), nil
}

// appTokenFiles lists the app token files for host (not the .url companions).
func appTokenFiles(dir, host string) ([]string, error) {
	matches, err := filepath.Glob(filepath.Join(dir, globEscape(host)+"-*-token"))
	if err != nil {
		return nil, err
	}
	return matches, nil
}

// globEscape escapes glob metacharacters. A valid hostname has none, but the
// host comes from user input.
func globEscape(s string) string {
	r := strings.NewReplacer(`*`, `\*`, `?`, `\?`, `[`, `\[`, `\`, `\\`)
	return r.Replace(s)
}

// findAppToken returns the app token for host with the latest expiry, or
// os.ErrNotExist when there is none.
func findAppToken(host string) (*tokenInfo, error) {
	dir, err := cloudflaredDir()
	if err != nil {
		return nil, err
	}
	files, err := appTokenFiles(dir, host)
	if err != nil {
		return nil, err
	}
	var best *tokenInfo
	for _, f := range files {
		t, err := readToken(f)
		if err != nil {
			continue // unreadable or not a JWT: ignore, cloudflared will replace it
		}
		if best == nil || t.expires.After(best.expires) {
			best = t
		}
	}
	if best == nil {
		return nil, os.ErrNotExist
	}
	return best, nil
}

func readToken(path string) (*tokenInfo, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	claims, err := jwtClaims(strings.TrimSpace(string(b)))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	return &tokenInfo{path: path, expires: claims.expires(), issuer: claims.Iss, email: claims.Email}, nil
}

type jwtPayload struct {
	Exp   float64 `json:"exp"`
	Iss   string  `json:"iss"`
	Email string  `json:"email"`
}

func (p jwtPayload) expires() time.Time { return time.Unix(int64(p.Exp), 0) }

func jwtClaims(token string) (jwtPayload, error) {
	var p jwtPayload
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return p, errors.New("not a JWT")
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return p, fmt.Errorf("bad JWT payload: %w", err)
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return p, fmt.Errorf("bad JWT payload: %w", err)
	}
	if p.Exp == 0 {
		return p, errors.New("JWT has no exp")
	}
	return p, nil
}

// tokenState is the result of checking the local token.
type tokenState struct {
	tok   *tokenInfo
	valid bool
	left  time.Duration
}

// Treat a token as expired a minute early, so a check that passes does not
// hand over a token that dies mid-request.
const expirySlack = time.Minute

func checkToken(host string, now time.Time) (tokenState, error) {
	tok, err := findAppToken(host)
	if errors.Is(err, os.ErrNotExist) {
		return tokenState{}, nil
	}
	if err != nil {
		return tokenState{}, err
	}
	left := tok.expires.Sub(now)
	return tokenState{tok: tok, valid: left > expirySlack, left: left}, nil
}

// teamHost extracts "team.cloudflareaccess.com" from an issuer URL.
func teamHost(issuer string) string {
	u, err := url.Parse(issuer)
	if err != nil || u.Host == "" || !hostRe.MatchString(u.Host) {
		return ""
	}
	return strings.ToLower(u.Host)
}

func formatLeft(d time.Duration) string {
	if d <= 0 {
		return "expired"
	}
	days := int(d.Hours()) / 24
	hours := int(d.Hours()) % 24
	if days > 0 {
		return fmt.Sprintf("%dd %dh left", days, hours)
	}
	return fmt.Sprintf("%dh %dm left", int(d.Hours()), int(d.Minutes())%60)
}
