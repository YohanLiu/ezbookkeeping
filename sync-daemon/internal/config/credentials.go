package config

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strings"
	"time"
)

const keychainTimeout = 5 * time.Second

// securityBinary is the macOS Keychain CLI path (variable for tests).
var securityBinary = "/usr/bin/security"

// execCommandContext is indirected for tests that want to intercept exec calls.
var execCommandContext = exec.CommandContext

// commandRunner runs a command with stdout/stderr captured into separate
// buffers so stderr content is never mixed into returned credential values.
type commandRunner func(ctx context.Context, name string, args ...string) (stdout, stderr []byte, err error)

func defaultRunCommand(ctx context.Context, name string, args ...string) ([]byte, []byte, error) {
	cmd := execCommandContext(ctx, name, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.Bytes(), stderr.Bytes(), err
}

// runCommand is replaceable in unit tests so tests never invoke real security(1).
var runCommand commandRunner = defaultRunCommand

// readEnvFile reads KEY=VALUE lines from an env file and returns the value for
// the first matching key. It ignores blank lines and '#' comments, accepts an
// optional 'export ' prefix, and strips matching surrounding single or double
// quotes. Values are returned literally: shell variables ($VAR) and command
// substitutions are NEVER expanded and nothing is executed. CRLF line endings
// are handled. Errors name the key and file path but never contain file values.
func readEnvFile(path, key string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read env file %q: %w", path, err)
	}

	for _, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(raw) // also strips trailing '\r' from CRLF files
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if rest, ok := strings.CutPrefix(line, "export"); ok && len(rest) > 0 && (rest[0] == ' ' || rest[0] == '\t') {
			line = strings.TrimSpace(rest)
		}

		eq := strings.IndexByte(line, '=')
		if eq < 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		if k != key {
			continue
		}

		val := strings.TrimSpace(line[eq+1:])
		if len(val) >= 2 {
			first, last := val[0], val[len(val)-1]
			if (first == '"' && last == '"') || (first == '\'' && last == '\'') {
				val = val[1 : len(val)-1]
			}
		}
		return val, nil
	}

	return "", fmt.Errorf("key %q not found in env file %q", key, path)
}

// readKeychain reads a generic password from macOS Keychain by running:
//
//	/usr/bin/security find-generic-password -s <service> [-a <account>] -w
//
// with a 5-second timeout. Only trailing newlines ('\r', '\n') are stripped from
// stdout (surrounding spaces inside the password are preserved). On failure it
// returns a generic error that never includes stderr, stdout, or underlying
// error text, which could echo sensitive material. Nothing is written to stderr.
func readKeychain(service, account string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), keychainTimeout)
	defer cancel()

	args := []string{"find-generic-password", "-s", service}
	if account != "" {
		args = append(args, "-a", account)
	}
	args = append(args, "-w")

	stdout, _, err := runCommand(ctx, securityBinary, args...)
	if err != nil {
		// Intentionally omit stderr, stdout, and err details: stderr or echoed
		// output may contain credential material.
		return "", fmt.Errorf("keychain: failed to read generic password for service %q (check item exists and access is allowed)", service)
	}

	return strings.TrimRight(string(stdout), "\r\n"), nil
}

// Redact replaces every non-empty, non-whitespace secret substring in text with
// "***". Empty or whitespace-only secrets are ignored so they never corrupt
// ordinary text. Longer secrets are replaced first so overlapping secrets do
// not leave partial suffixes exposed.
func Redact(text string, secrets ...string) string {
	nonEmpty := make([]string, 0, len(secrets))
	for _, s := range secrets {
		if s == "" || strings.TrimSpace(s) == "" {
			continue
		}
		nonEmpty = append(nonEmpty, s)
	}
	sort.SliceStable(nonEmpty, func(i, j int) bool {
		return len(nonEmpty[i]) > len(nonEmpty[j])
	})
	for _, s := range nonEmpty {
		text = strings.ReplaceAll(text, s, "***")
	}
	return text
}
