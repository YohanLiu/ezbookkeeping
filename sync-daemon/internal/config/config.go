// Package config loads and validates the sync-daemon YAML configuration and
// resolves S3/API credentials from macOS Keychain, environment variables,
// chmod-600 env files, or (with a warning) plaintext YAML fields.
package config

import (
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// Default values applied when optional YAML keys are omitted.
const (
	DefaultRootPrefix      = "ebk-sync/v1"
	DefaultEZAPIBaseURL    = "http://127.0.0.1:8081"
	DefaultStateDir        = "~/.local/share/ebk-sync"
	DefaultStatusListen    = "127.0.0.1:18765"
	DefaultCronIntervalSec = 300
	DefaultHTTPTimeoutSec  = 60
	DefaultKeychainService = "ebk-sync"
	MinCronIntervalSec     = 300
)

// stderrOut receives non-fatal configuration warnings. It defaults to os.Stderr.
// Tests in this package may swap it temporarily (without t.Parallel) to capture
// warnings deterministically.
var stderrOut io.Writer = os.Stderr

func warnf(format string, args ...any) {
	if stderrOut == nil {
		return
	}
	msg := fmt.Sprintf(format, args...)
	fmt.Fprintf(stderrOut, "ebk-sync config warning: %s\n", msg)
}

// CredentialSource describes how to obtain one credential without storing its
// plaintext value in the YAML config file.
//
// Supported Type values:
//   - "keychain": macOS Keychain generic password via /usr/bin/security.
//     Service defaults to "ebk-sync" when empty; Account is optional (omitting
//     Account runs security find-generic-password without -a).
//   - "env": environment variable. The variable name is Name (or Key when Name
//     is empty). The variable must be set to a non-empty value.
//   - "envfile": KEY=VALUE file at Path (supports leading "~"). The key name is
//     Name (or Key when Name is empty). File mode other than 0600 triggers a
//     non-fatal stderr warning reminding to run chmod 600.
type CredentialSource struct {
	Type    string `yaml:"type"`
	Service string `yaml:"service,omitempty"`
	Account string `yaml:"account,omitempty"`
	Name    string `yaml:"name,omitempty"`
	Key     string `yaml:"key,omitempty"`
	Path    string `yaml:"path,omitempty"`
}

// keyName returns the environment variable name (for "env") or env file key name
// (for "envfile"): Name takes precedence, falling back to Key.
func (s CredentialSource) keyName() string {
	if s.Name != "" {
		return s.Name
	}
	return s.Key
}

// Config is the sync-daemon configuration loaded from YAML.
type Config struct {
	// RootPrefix is the S3 key prefix under which all sync objects live.
	// Defaults to "ebk-sync/v1"; leading/trailing '/' are normalized away.
	RootPrefix string `yaml:"rootPrefix"`
	// Endpoint is the S3 endpoint URL (e.g. "https://s3.cn-south-1.qiniucs.com").
	// Must be https:// for any host, or http:// only on loopback (local fake-s3).
	Endpoint string `yaml:"endpoint"`
	// Region is the S3 region (e.g. "cn-south-1"). Required.
	Region string `yaml:"region"`
	// Bucket is the S3 bucket (space) name. Required.
	Bucket string `yaml:"bucket"`
	// UsePathStyle selects path-style S3 addressing. Defaults to true when
	// omitted; an explicit `usePathStyle: false` is respected.
	UsePathStyle bool `yaml:"usePathStyle"`

	// Credential references (preferred over plaintext fields below).
	AccessKeySource CredentialSource `yaml:"accessKeySource,omitempty"`
	SecretKeySource CredentialSource `yaml:"secretKeySource,omitempty"`
	APITokenSource  CredentialSource `yaml:"apiTokenSource,omitempty"`

	// Plaintext fallback credentials. Discouraged: when non-empty, Load emits a
	// stderr warning recommending credential references instead.
	AccessKey string `yaml:"accessKey,omitempty"`
	SecretKey string `yaml:"secretKey,omitempty"`
	APIToken  string `yaml:"apiToken,omitempty"`

	// EZAPIBaseURL is the base URL of the ezBookkeeping API to replay against.
	// Defaults to "http://127.0.0.1:8081". Must be http(s) on a loopback host
	// (127.0.0.1, localhost, ::1); port 8081 is allowed (production local replay).
	EZAPIBaseURL string `yaml:"ezapiBaseURL"`
	// ProdDBPath is the read-only path of the production SQLite database (used
	// via Online Backup API snapshots). Supports leading "~". Required non-empty.
	ProdDBPath string `yaml:"prodDBPath"`
	// StateDir holds state.db, state.db.lock and inbox/. Defaults to
	// "~/.local/share/ebk-sync"; leading "~" is expanded.
	StateDir string `yaml:"stateDir"`
	// StatusListen is the loopback listen address of the status HTTP page.
	// Defaults to "127.0.0.1:18765" when omitted; an explicit `statusListen: ""`
	// disables the HTTP status page. Host must be a loopback IP or localhost.
	StatusListen string `yaml:"statusListen"`
	// CronIntervalSec is the loop interval in seconds. Defaults to 300 when
	// omitted; values < 300 (including explicit 0) are rejected.
	CronIntervalSec int `yaml:"cronIntervalSec"`
	// HTTPTimeoutSec is the outbound HTTP timeout in seconds. Defaults to 60.
	HTTPTimeoutSec int `yaml:"httpTimeoutSec"`
	// MobileMacBaseURL is an optional base URL (e.g. a Tailscale HTTPS address)
	// written into the pairing QR payload so the phone can fetch historical
	// pictures online. Local use only: never commit to git or write to logs.
	MobileMacBaseURL string `yaml:"mobileMacBaseURL,omitempty"`
	// BackupBucket is an optional target S3 bucket for daily daemon state.db
	// backups (daemon-backup/state-YYYY-MM-DD.db.gz). When empty, backups stay
	// in Bucket (same private bucket). Used by C13/C14/C16 backup wiring.
	BackupBucket string `yaml:"backupBucket,omitempty"`
}

// ResolvedSecrets holds the plaintext credentials resolved at Load time.
// Never log these fields directly; wrap log/error output with Redact or use the
// Redact method on ResolvedSecrets.
type ResolvedSecrets struct {
	AccessKey string
	SecretKey string
	APIToken  string
}

// Redact replaces this credential's non-empty secret values in text with "***".
func (s ResolvedSecrets) Redact(text string) string {
	return Redact(text, s.AccessKey, s.SecretKey, s.APIToken)
}

// ExpandHome expands a leading "~" or "~/" to the current user's home directory.
// Paths such as "~otheruser/x" or paths without a leading "~" are left unchanged.
func ExpandHome(path string) string {
	if path != "~" && !strings.HasPrefix(path, "~/") {
		return path
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return path
	}
	if path == "~" {
		return home
	}
	return filepath.Join(home, strings.TrimPrefix(path, "~/"))
}

// defaultConfig returns a Config pre-filled with defaults for keys that must
// distinguish "omitted in YAML" from "explicitly set to zero value".
// yaml.Unmarshal only overwrites struct fields present in the YAML document,
// so pre-filling here makes omitted usePathStyle default to true while explicit
// usePathStyle: false stays false, and omitted statusListen default while
// explicit statusListen: "" stays empty (disabling the HTTP status page).
func defaultConfig() Config {
	return Config{
		RootPrefix:      DefaultRootPrefix,
		UsePathStyle:    true,
		EZAPIBaseURL:    DefaultEZAPIBaseURL,
		StateDir:        DefaultStateDir,
		StatusListen:    DefaultStatusListen,
		CronIntervalSec: DefaultCronIntervalSec,
		HTTPTimeoutSec:  DefaultHTTPTimeoutSec,
	}
}

// Load reads, parses, validates and resolves credentials from the YAML file at
// path (supports leading "~").
//
// Validation runs before credential resolution. Credentials are resolved from
// their CredentialSource, or from plaintext accessKey/secretKey/apiToken fields
// when the corresponding source Type is empty (emitting a stderr warning).
func Load(path string) (*Config, ResolvedSecrets, error) {
	cfgPath := ExpandHome(path)
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		return nil, ResolvedSecrets{}, fmt.Errorf("read config file %q: %w", cfgPath, err)
	}

	cfg := defaultConfig()
	if err := yaml.Unmarshal(data, &cfg); err != nil {
		return nil, ResolvedSecrets{}, fmt.Errorf("parse config YAML %q: %w", cfgPath, err)
	}
	if err := cfg.Validate(); err != nil {
		return nil, ResolvedSecrets{}, fmt.Errorf("validate config %q: %w", cfgPath, err)
	}

	ak, err := resolveCredential("accessKey", cfg.AccessKeySource, cfg.AccessKey)
	if err != nil {
		return nil, ResolvedSecrets{}, err
	}
	sk, err := resolveCredential("secretKey", cfg.SecretKeySource, cfg.SecretKey)
	if err != nil {
		return nil, ResolvedSecrets{}, err
	}
	token, err := resolveCredential("apiToken", cfg.APITokenSource, cfg.APIToken)
	if err != nil {
		return nil, ResolvedSecrets{}, err
	}

	return &cfg, ResolvedSecrets{AccessKey: ak, SecretKey: sk, APIToken: token}, nil
}

// Validate checks configuration invariants and applies defaults/normalization on
// the receiver (RootPrefix trim, EZAPIBaseURL/StateDir defaults and ~ expansion,
// ProdDBPath ~ expansion, and HTTPTimeoutSec <= 0 default to 60).
// It does not require plaintext credentials to be present.
func (c *Config) Validate() error {
	if c == nil {
		return fmt.Errorf("config is nil")
	}

	c.RootPrefix = strings.Trim(strings.TrimSpace(c.RootPrefix), "/")
	if c.RootPrefix == "" {
		return fmt.Errorf("rootPrefix must not be empty")
	}

	c.Endpoint = strings.TrimSpace(c.Endpoint)
	u, err := url.Parse(c.Endpoint)
	if err != nil || u.Hostname() == "" {
		return fmt.Errorf("endpoint must be a valid URL with a host")
	}
	switch u.Scheme {
	case "https":
		// Allowed for any host.
	case "http":
		if !isLoopbackHost(u.Hostname()) {
			return fmt.Errorf("endpoint with http:// is only allowed on loopback (127.0.0.1, localhost, ::1), got host %q", u.Hostname())
		}
	default:
		return fmt.Errorf("endpoint must use https:// (or http:// on loopback only), got scheme %q", u.Scheme)
	}

	if strings.TrimSpace(c.Region) == "" {
		return fmt.Errorf("region must not be empty")
	}
	if strings.TrimSpace(c.Bucket) == "" {
		return fmt.Errorf("bucket must not be empty")
	}

	if strings.TrimSpace(c.EZAPIBaseURL) == "" {
		c.EZAPIBaseURL = DefaultEZAPIBaseURL
	}
	c.EZAPIBaseURL = strings.TrimSpace(c.EZAPIBaseURL)
	eu, err := url.Parse(c.EZAPIBaseURL)
	if err != nil || (eu.Scheme != "http" && eu.Scheme != "https") || !isLoopbackHost(eu.Hostname()) {
		return fmt.Errorf("ezapiBaseURL must be an http(s) URL on loopback (127.0.0.1, localhost, ::1)")
	}

	if c.StatusListen != "" {
		host, port, err := net.SplitHostPort(c.StatusListen)
		if err != nil || host == "" || port == "" {
			return fmt.Errorf("statusListen must be a valid host:port address")
		}
		if !isLoopbackHost(host) {
			return fmt.Errorf("statusListen host %q must be loopback (refusing non-loopback listen address)", host)
		}
	}

	if c.CronIntervalSec < MinCronIntervalSec {
		return fmt.Errorf("cronIntervalSec must be >= %d seconds, got %d", MinCronIntervalSec, c.CronIntervalSec)
	}

	c.ProdDBPath = ExpandHome(c.ProdDBPath)
	if strings.TrimSpace(c.ProdDBPath) == "" {
		return fmt.Errorf("prodDBPath must not be empty")
	}

	if strings.TrimSpace(c.StateDir) == "" {
		c.StateDir = DefaultStateDir
	}
	c.StateDir = ExpandHome(c.StateDir)
	if strings.TrimSpace(c.StateDir) == "" {
		return fmt.Errorf("stateDir must not be empty")
	}

	if c.HTTPTimeoutSec <= 0 {
		c.HTTPTimeoutSec = DefaultHTTPTimeoutSec
	}

	return nil
}

// isLoopbackHost reports whether host is "localhost" or a loopback IP literal
// (IPv4 127.0.0.0/8 or IPv6 ::1). host must not include brackets or a port.
func isLoopbackHost(host string) bool {
	if host == "" {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func resolveCredential(fieldName string, src CredentialSource, plaintext string) (string, error) {
	if plaintext != "" {
		warnf("plaintext %s is set in config; prefer %sSource (keychain, env, or envfile) instead of plaintext secrets", fieldName, fieldName)
	}

	typ := strings.ToLower(strings.TrimSpace(src.Type))
	switch typ {
	case "":
		// Plaintext fallback (may be "" for optional credentials such as apiToken).
		return plaintext, nil

	case "env":
		name := src.keyName()
		if name == "" {
			return "", fmt.Errorf("%sSource: env source requires non-empty 'name' (environment variable name)", fieldName)
		}
		val := os.Getenv(name)
		if val == "" {
			return "", fmt.Errorf("%sSource: environment variable %q is unset or empty", fieldName, name)
		}
		return val, nil

	case "envfile":
		key := src.keyName()
		if key == "" {
			return "", fmt.Errorf("%sSource: envfile source requires non-empty 'name' (or 'key') key name", fieldName)
		}
		path := ExpandHome(src.Path)
		if strings.TrimSpace(path) == "" {
			return "", fmt.Errorf("%sSource: envfile source requires non-empty 'path'", fieldName)
		}
		info, err := os.Stat(path)
		if err != nil {
			return "", fmt.Errorf("%sSource: stat env file %q: %w", fieldName, path, err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			warnf("env file %q has mode %04o, expected 0600; run `chmod 600 %s` to tighten permissions", path, perm, path)
		}
		val, err := readEnvFile(path, key)
		if err != nil {
			return "", fmt.Errorf("%sSource: %w", fieldName, err)
		}
		if val == "" {
			return "", fmt.Errorf("%sSource: key %q in env file %q has an empty value", fieldName, key, path)
		}
		return val, nil

	case "keychain":
		service := src.Service
		if strings.TrimSpace(service) == "" {
			service = DefaultKeychainService
		}
		val, err := readKeychain(service, src.Account)
		if err != nil {
			return "", fmt.Errorf("%sSource: %w", fieldName, err)
		}
		return val, nil

	default:
		return "", fmt.Errorf("%sSource: unsupported credential source type %q (want keychain, env, or envfile)", fieldName, src.Type)
	}
}
