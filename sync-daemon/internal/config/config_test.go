package config

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// validBaseYAML returns a minimal valid config YAML with plaintext test
// credentials overridden by extra YAML lines appended at the top level.
func validBaseYAML(extra string) string {
	return `endpoint: https://s3.cn-south-1.qiniucs.com
region: cn-south-1
bucket: example-bucket
prodDBPath: /tmp/ebk-test-prod.db
` + extra
}

func writeConfigFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write config file: %v", err)
	}
	return path
}

func writeEnvFile(t *testing.T, content string, mode os.FileMode) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "credentials.env")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write env file: %v", err)
	}
	// Chmod explicitly because process umask may affect WriteFile permissions.
	if err := os.Chmod(path, mode); err != nil {
		t.Fatalf("chmod env file: %v", err)
	}
	return path
}

func captureStderr(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf := &bytes.Buffer{}
	orig := stderrOut
	stderrOut = buf
	t.Cleanup(func() { stderrOut = orig })
	return buf
}

func TestLoadEnvAndEnvFileSourcesAndDefaults(t *testing.T) {
	envPath := writeEnvFile(t, ""+
		"# this is a comment line\n"+
		"\n"+
		"export EBK_TEST_AK=\"test-ak-envfile-001\"\r\n"+
		"EBK_TEST_SK='test-sk-envfile-002'\n"+
		"EBK_TEST_TOKEN=plain-token-003\n", 0o600)
	t.Setenv("EBK_CONFIG_TEST_KEY", "test-ak-123")

	yamlBody := validBaseYAML(fmt.Sprintf(`
accessKeySource:
  type: env
  name: EBK_CONFIG_TEST_KEY
secretKeySource:
  type: envfile
  path: %s
  key: EBK_TEST_SK
apiTokenSource:
  type: envfile
  path: %s
  name: EBK_TEST_TOKEN
`, envPath, envPath))

	stderrBuf := captureStderr(t)
	cfg, secrets, err := Load(writeConfigFile(t, yamlBody))
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if secrets.AccessKey != "test-ak-123" {
		t.Errorf("AccessKey = %q, want %q", secrets.AccessKey, "test-ak-123")
	}
	if secrets.SecretKey != "test-sk-envfile-002" {
		t.Errorf("SecretKey = %q, want %q", secrets.SecretKey, "test-sk-envfile-002")
	}
	if secrets.APIToken != "plain-token-003" {
		t.Errorf("APIToken = %q, want %q", secrets.APIToken, "plain-token-003")
	}

	// Verify defaults on omitted keys.
	if cfg.RootPrefix != "ebk-sync/v1" {
		t.Errorf("RootPrefix = %q, want default ebk-sync/v1", cfg.RootPrefix)
	}
	if !cfg.UsePathStyle {
		t.Errorf("UsePathStyle = false, want default true")
	}
	if cfg.EZAPIBaseURL != "http://127.0.0.1:8081" {
		t.Errorf("EZAPIBaseURL = %q, want http://127.0.0.1:8081", cfg.EZAPIBaseURL)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("UserHomeDir: %v", err)
	}
	if wantState := filepath.Join(home, ".local/share/ebk-sync"); cfg.StateDir != wantState {
		t.Errorf("StateDir = %q, want %q", cfg.StateDir, wantState)
	}
	if cfg.StatusListen != "127.0.0.1:18765" {
		t.Errorf("StatusListen = %q, want 127.0.0.1:18765", cfg.StatusListen)
	}
	if cfg.CronIntervalSec != 300 {
		t.Errorf("CronIntervalSec = %d, want 300", cfg.CronIntervalSec)
	}
	if cfg.HTTPTimeoutSec != 60 {
		t.Errorf("HTTPTimeoutSec = %d, want 60", cfg.HTTPTimeoutSec)
	}
	if cfg.BackupBucket != "" {
		t.Errorf("BackupBucket = %q, want empty by default", cfg.BackupBucket)
	}
	if stderrBuf.Len() != 0 {
		t.Errorf("expected no warnings on clean config, got stderr: %s", stderrBuf.String())
	}
}

func TestEnvFileExportQuotedAndLiteralValues(t *testing.T) {
	envPath := writeEnvFile(t, ""+
		"  # leading space comment\n"+
		"\texport\tEBK_TAB_KEY = 'single-quoted-value'\n"+
		"export EBK_DQ_KEY=\"value with #hash and $HOME literal\"\n"+
		"EBK_EQ_KEY = abc=def==\n", 0o600)

	// name field for envfile key.
	typ := "envfile"
	cases := []struct {
		src  CredentialSource
		want string
	}{
		{CredentialSource{Type: typ, Path: envPath, Name: "EBK_TAB_KEY"}, "single-quoted-value"},
		{CredentialSource{Type: "envfile", Path: envPath, Name: "EBK_DQ_KEY"}, "value with #hash and $HOME literal"},
		{CredentialSource{Type: "envfile", Path: envPath, Name: "EBK_EQ_KEY"}, "abc=def=="},
	}
	for i, tc := range cases {
		got, err := resolveCredential("accessKey", tc.src, "")
		if err != nil {
			t.Fatalf("case %d: resolveCredential: %v", i, err)
		}
		if got != tc.want {
			t.Errorf("case %d: got %q, want %q", i, got, tc.want)
		}
	}

	// Ensure $HOME was not expanded (literal preservation).
	v, err := readEnvFile(envPath, "EBK_DQ_KEY")
	if err != nil {
		t.Fatalf("readEnvFile: %v", err)
	}
	if strings.Contains(v, ExpandHome("~")) {
		t.Errorf("env value must not expand $HOME, got %q", v)
	}

	// Missing key error mentions key & path but never other secret values.
	_, err = readEnvFile(envPath, "DOES_NOT_EXIST")
	if err == nil {
		t.Fatal("expected error for missing key")
	}
	if !strings.Contains(err.Error(), "DOES_NOT_EXIST") || !strings.Contains(err.Error(), envPath) {
		t.Errorf("missing key error should mention key and path, got: %v", err)
	}
	if strings.Contains(err.Error(), "single-quoted-value") {
		t.Errorf("error must not leak other secret values: %v", err)
	}
}

func TestEnvSourceErrors(t *testing.T) {
	t.Setenv("EBK_CONFIG_TEST_EMPTY", "")

	cases := []struct {
		name    string
		src     CredentialSource
		wantSub string
	}{
		{"unset env", CredentialSource{Type: "env", Name: "EBK_CONFIG_TEST_DEFINITELY_UNSET_98765"}, "EBK_CONFIG_TEST_DEFINITELY_UNSET_98765"},
		{"empty env", CredentialSource{Type: "env", Name: "EBK_CONFIG_TEST_EMPTY"}, "EBK_CONFIG_TEST_EMPTY"},
		{"missing name", CredentialSource{Type: "env"}, "name"},
		{"unknown type", CredentialSource{Type: "vault"}, "unsupported"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := resolveCredential("accessKey", tc.src, "")
			if err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("expected error containing %q, got %v", tc.wantSub, err)
			}
		})
	}
}

func TestCronIntervalSecValidation(t *testing.T) {
	cases := []struct {
		name      string
		line      string
		wantErr   bool
		wantValue int
	}{
		{"too small 60", "cronIntervalSec: 60\n", true, 0},
		{"too small 299", "cronIntervalSec: 299\n", true, 0},
		{"explicit zero", "cronIntervalSec: 0\n", true, 0},
		{"negative", "cronIntervalSec: -10\n", true, 0},
		{"omitted defaults to 300", "", false, 300},
		{"explicit 300", "cronIntervalSec: 300\n", false, 300},
		{"explicit 900", "cronIntervalSec: 900\n", false, 900},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			captureStderr(t)
			yml := validBaseYAML("accessKey: test-ak\nsecretKey: test-sk\n" + tc.line)
			cfg, _, err := Load(writeConfigFile(t, yml))
			if tc.wantErr {
				if err == nil {
					t.Fatal("expected Load error, got nil")
				}
				if !strings.Contains(err.Error(), "cronIntervalSec") {
					t.Errorf("error should mention cronIntervalSec: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected Load error: %v", err)
			}
			if cfg.CronIntervalSec != tc.wantValue {
				t.Errorf("CronIntervalSec = %d, want %d", cfg.CronIntervalSec, tc.wantValue)
			}
		})
	}
}

func TestStatusListenValidation(t *testing.T) {
	cases := []struct {
		name     string
		line     string
		wantErr  bool
		wantAddr string
	}{
		{"wildcard IPv4", "statusListen: \"0.0.0.0:18765\"\n", true, ""},
		{"wildcard IPv6", "statusListen: \"[::]:18765\"\n", true, ""},
		{"LAN IP", "statusListen: \"192.168.1.20:18765\"\n", true, ""},
		{"empty host", "statusListen: \":18765\"\n", true, ""},
		{"missing port", "statusListen: \"127.0.0.1\"\n", true, ""},
		{"empty port", "statusListen: \"127.0.0.1:\"\n", true, ""},
		{"omitted defaults", "", false, "127.0.0.1:18765"},
		{"explicit empty disables", "statusListen: \"\"\n", false, ""},
		{"explicit loopback", "statusListen: \"127.0.0.1:19001\"\n", false, "127.0.0.1:19001"},
		{"localhost", "statusListen: \"localhost:18765\"\n", false, "localhost:18765"},
		{"IPv6 loopback", "statusListen: \"[::1]:18765\"\n", false, "[::1]:18765"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, _, err := Load(writeConfigFile(t, validBaseYAML(tc.line)))
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected Load error for %s, got nil", tc.line)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected Load error: %v", err)
			}
			if cfg.StatusListen != tc.wantAddr {
				t.Errorf("StatusListen = %q, want %q", cfg.StatusListen, tc.wantAddr)
			}
		})
	}
}

func TestEZAPIBaseURLValidation(t *testing.T) {
	cases := []struct {
		name    string
		line    string
		wantErr bool
		wantURL string
	}{
		{"LAN IP", "ezapiBaseURL: \"http://192.168.1.5:8081\"\n", true, ""},
		{"public domain", "ezapiBaseURL: \"http://evil.example.com:8081\"\n", true, ""},
		{"https remote", "ezapiBaseURL: \"https://s3.cn-south-1.qiniucs.com\"\n", true, ""},
		{"non-http scheme", "ezapiBaseURL: \"ftp://127.0.0.1:8081\"\n", true, ""},
		{"explicit port 8081 loopback", "ezapiBaseURL: \"http://127.0.0.1:8081\"\n", false, "http://127.0.0.1:8081"},
		{"omitted default", "", false, "http://127.0.0.1:8081"},
		{"loopback other port", "ezapiBaseURL: \"http://127.0.0.1:18081\"\n", false, "http://127.0.0.1:18081"},
		{"localhost", "ezapiBaseURL: \"http://localhost:8081\"\n", false, "http://localhost:8081"},
		{"IPv6 loopback", "ezapiBaseURL: \"http://[::1]:8081\"\n", false, "http://[::1]:8081"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, _, err := Load(writeConfigFile(t, validBaseYAML(tc.line)))
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for ezapiBaseURL case %s", tc.name)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if cfg.EZAPIBaseURL != tc.wantURL {
				t.Errorf("EZAPIBaseURL = %q, want %q", cfg.EZAPIBaseURL, tc.wantURL)
			}
		})
	}
}

func TestEndpointRootPrefixUsePathStyleAndOtherFields(t *testing.T) {
	t.Run("endpoint schemes and hosts", func(t *testing.T) {
		cases := []struct {
			ep      string
			wantErr bool
		}{
			{"http://evil.example.com", true},
			{"http://evil.example.com:9000", true},
			{"ftp://s3.example.com", true},
			{"s3.cn-south-1.qiniucs.com", true},
			{"https://", true},
			{"http://127.0.0.1:9000", false},
			{"http://localhost:9000", false},
			{"http://[::1]:9000", false},
			{"https://s3.cn-south-1.qiniucs.com", false},
			{"https://example-bucket.s3.example.com", false},
		}
		for _, tc := range cases {
			yml := fmt.Sprintf("endpoint: %q\nregion: cn-south-1\nbucket: example-bucket\nprodDBPath: /tmp/x.db\n", tc.ep)
			_, _, err := Load(writeConfigFile(t, yml))
			if tc.wantErr && err == nil {
				t.Errorf("endpoint %q: expected error, got nil", tc.ep)
			}
			if !tc.wantErr && err != nil {
				t.Errorf("endpoint %q: unexpected error: %v", tc.ep, err)
			}
		}
	})

	t.Run("usePathStyle default and explicit false", func(t *testing.T) {
		cfg, _, err := Load(writeConfigFile(t, validBaseYAML("")))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if !cfg.UsePathStyle {
			t.Error("expected UsePathStyle true when omitted")
		}

		cfg, _, err = Load(writeConfigFile(t, validBaseYAML("usePathStyle: false\n")))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.UsePathStyle {
			t.Error("expected UsePathStyle false when explicitly set to false")
		}

		cfg, _, err = Load(writeConfigFile(t, validBaseYAML("usePathStyle: true\n")))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if !cfg.UsePathStyle {
			t.Error("expected UsePathStyle true when explicitly set to true")
		}
	})

	t.Run("rootPrefix normalization and validation", func(t *testing.T) {
		cfg, _, err := Load(writeConfigFile(t, validBaseYAML("rootPrefix: /team/ebk/v2/\n")))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.RootPrefix != "team/ebk/v2" {
			t.Errorf("RootPrefix = %q, want team/ebk/v2", cfg.RootPrefix)
		}
		if _, _, err := Load(writeConfigFile(t, validBaseYAML("rootPrefix: \"\"\n"))); err == nil {
			t.Error("explicit empty rootPrefix should error")
		}
		if _, _, err := Load(writeConfigFile(t, validBaseYAML("rootPrefix: \"/\"\n"))); err == nil {
			t.Error("rootPrefix '/' normalizing to empty should error")
		}
	})

	t.Run("required region bucket prodDBPath", func(t *testing.T) {
		if _, _, err := Load(writeConfigFile(t, "endpoint: https://s3.example.com\nregion: \"\"\nbucket: example-bucket\nprodDBPath: /tmp/x.db\n")); err == nil {
			t.Error("empty region should error")
		}
		if _, _, err := Load(writeConfigFile(t, "endpoint: https://s3.example.com\nregion: cn-south-1\nbucket: \"\"\nprodDBPath: /tmp/x.db\n")); err == nil {
			t.Error("empty bucket should error")
		}
		if _, _, err := Load(writeConfigFile(t, "endpoint: https://s3.example.com\nregion: cn-south-1\nbucket: example-bucket\n")); err == nil {
			t.Error("missing prodDBPath should error")
		}
	})

	t.Run("httpTimeoutSec stateDir and optional fields", func(t *testing.T) {
		home, _ := os.UserHomeDir()
		cfg, _, err := Load(writeConfigFile(t, validBaseYAML(
			"httpTimeoutSec: -3\nstateDir: ~/ebk-state-test\nmobileMacBaseURL: https://mac.example.com\nbackupBucket: example-backup-bucket\n")))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.HTTPTimeoutSec != 60 {
			t.Errorf("HTTPTimeoutSec = %d, want default 60 for negative input", cfg.HTTPTimeoutSec)
		}
		if cfg.StateDir != filepath.Join(home, "ebk-state-test") {
			t.Errorf("StateDir = %q, want expanded home path", cfg.StateDir)
		}
		if cfg.MobileMacBaseURL != "https://mac.example.com" {
			t.Errorf("MobileMacBaseURL = %q", cfg.MobileMacBaseURL)
		}
		if cfg.BackupBucket != "example-backup-bucket" {
			t.Errorf("BackupBucket = %q", cfg.BackupBucket)
		}

		cfg, _, err = Load(writeConfigFile(t, validBaseYAML("httpTimeoutSec: 25\n")))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.HTTPTimeoutSec != 25 {
			t.Errorf("HTTPTimeoutSec = %d, want 25", cfg.HTTPTimeoutSec)
		}
	})
}

func TestValidateDirectMethod(t *testing.T) {
	c := &Config{
		Endpoint:        "https://s3.example.com",
		Region:          "dev-test-region",
		Bucket:          "example-bucket",
		RootPrefix:      "/custom/",
		StatusListen:    "127.0.0.1:18765",
		CronIntervalSec: 300,
		ProdDBPath:      "/tmp/prod.db",
		HTTPTimeoutSec:  0,
	}
	if err := c.Validate(); err != nil {
		t.Fatalf("Validate failed: %v", err)
	}
	if c.RootPrefix != "custom" {
		t.Errorf("RootPrefix = %q, want custom", c.RootPrefix)
	}
	if c.StateDir == "" || strings.Contains(c.StateDir, "~") {
		t.Errorf("StateDir should default and expand ~, got %q", c.StateDir)
	}
	if c.HTTPTimeoutSec != 60 {
		t.Errorf("HTTPTimeoutSec = %d, want 60", c.HTTPTimeoutSec)
	}
}

func TestReadKeychainMock(t *testing.T) {
	origRun := runCommand
	origStderr := stderrOut
	t.Cleanup(func() {
		runCommand = origRun
		stderrOut = origStderr
	})
	stderrBuf := &bytes.Buffer{}
	stderrOut = stderrBuf

	t.Run("with account", func(t *testing.T) {
		var gotName string
		var gotArgs []string
		var deadline time.Time
		var hasDeadline bool
		runCommand = func(ctx context.Context, name string, args ...string) ([]byte, []byte, error) {
			gotName = name
			gotArgs = append([]string(nil), args...)
			deadline, hasDeadline = ctx.Deadline()
			return []byte("kc-password-value-123\r\n"), nil, nil
		}
		got, err := readKeychain("ebk-s3-service", "user-account")
		if err != nil {
			t.Fatalf("readKeychain: %v", err)
		}
		if got != "kc-password-value-123" {
			t.Errorf("password = %q, want trailing newline stripped", got)
		}
		if gotName != "/usr/bin/security" {
			t.Errorf("binary = %q, want /usr/bin/security", gotName)
		}
		wantArgs := []string{"find-generic-password", "-s", "ebk-s3-service", "-a", "user-account", "-w"}
		if !reflect.DeepEqual(gotArgs, wantArgs) {
			t.Errorf("args = %v, want %v", gotArgs, wantArgs)
		}
		if !hasDeadline {
			t.Fatal("expected context timeout deadline to be set")
		}
		remaining := time.Until(deadline)
		if remaining <= 4*time.Second || remaining > 5*time.Second {
			t.Errorf("timeout remaining = %v, want ~5s", remaining)
		}
	})

	t.Run("without account and preserving inner spaces", func(t *testing.T) {
		var gotArgs []string
		runCommand = func(ctx context.Context, name string, args ...string) ([]byte, []byte, error) {
			gotArgs = append([]string(nil), args...)
			return []byte("  spaced-pass  \n"), nil, nil
		}
		got, err := readKeychain("only-service", "")
		if err != nil {
			t.Fatalf("readKeychain: %v", err)
		}
		if got != "  spaced-pass  " {
			t.Errorf("password = %q, want surrounding spaces preserved and newline removed", got)
		}
		wantArgs := []string{"find-generic-password", "-s", "only-service", "-w"}
		if !reflect.DeepEqual(gotArgs, wantArgs) {
			t.Errorf("args = %v, want %v", gotArgs, wantArgs)
		}
	})

	t.Run("failure never leaks stderr or secret", func(t *testing.T) {
		const stderrSecret = "super-secret-in-stderr-xyz"
		const stdoutSecret = "secret-in-stdout-abc"
		runCommand = func(ctx context.Context, name string, args ...string) ([]byte, []byte, error) {
			return []byte(stdoutSecret), []byte("security: error echoed " + stderrSecret), errors.New("exit status 36")
		}
		got, err := readKeychain("fail-service", "fail-account")
		if err == nil {
			t.Fatal("expected error on non-zero exit")
		}
		if got != "" {
			t.Errorf("expected empty secret on failure, got %q", got)
		}
		for _, leak := range []string{stderrSecret, stdoutSecret, "security: error"} {
			if strings.Contains(err.Error(), leak) {
				t.Errorf("error leaks sensitive content %q: %v", leak, err)
			}
		}
		if strings.Contains(stderrBuf.String(), stderrSecret) || strings.Contains(stderrBuf.String(), stdoutSecret) {
			t.Errorf("stderr writer must not receive secret/stderr content: %q", stderrBuf.String())
		}
	})
}

func TestDefaultRunCommandUsesExecCommandContext(t *testing.T) {
	origExec := execCommandContext
	t.Cleanup(func() { execCommandContext = origExec })

	var gotName string
	var gotArgs []string
	execCommandContext = func(ctx context.Context, name string, arg ...string) *exec.Cmd {
		gotName = name
		gotArgs = arg
		// Spawn a real short-lived shell process to verify stdout/stderr separation.
		return exec.CommandContext(ctx, "/bin/sh", "-c", "printf out-data; printf err-data >&2; exit 7")
	}

	stdout, stderr, err := defaultRunCommand(context.Background(), securityBinary, "find-generic-password", "-w")
	if err == nil {
		t.Fatal("expected non-nil exit error")
	}
	if gotName != securityBinary {
		t.Errorf("gotName = %q, want %q", gotName, securityBinary)
	}
	if !reflect.DeepEqual(gotArgs, []string{"find-generic-password", "-w"}) {
		t.Errorf("gotArgs = %v", gotArgs)
	}
	if string(stdout) != "out-data" || string(stderr) != "err-data" {
		t.Errorf("stdout=%q stderr=%q, want separated buffers", stdout, stderr)
	}
}

func TestLoadWithKeychainSources(t *testing.T) {
	origRun := runCommand
	t.Cleanup(func() { runCommand = origRun })

	type call struct {
		service string
		account string
	}
	var calls []call
	runCommand = func(ctx context.Context, name string, args ...string) ([]byte, []byte, error) {
		// args: find-generic-password -s <service> [-a <account>] -w
		service := args[2]
		account := ""
		if len(args) == 6 {
			account = args[4]
		}
		calls = append(calls, call{service: service, account: account})
		switch len(calls) {
		case 1:
			return []byte("kc-ak-value\n"), nil, nil
		case 2:
			return []byte("kc-sk-value\n"), nil, nil
		default:
			return []byte("kc-token-value\n"), nil, nil
		}
	}

	yml := validBaseYAML(`
accessKeySource:
  type: keychain
  service: custom-ebk-svc
  account: ak-user
secretKeySource:
  type: keychain
  account: sk-user
apiTokenSource:
  type: keychain
  service: custom-token-svc
  account: token-user
`)
	cfg, secrets, err := Load(writeConfigFile(t, yml))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	_ = cfg
	wantCalls := []call{
		{service: "custom-ebk-svc", account: "ak-user"},
		{service: DefaultKeychainService, account: "sk-user"}, // default service when omitted
		{service: "custom-token-svc", account: "token-user"},
	}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Errorf("keychain calls = %+v, want %+v", calls, wantCalls)
	}
	wantSecrets := ResolvedSecrets{AccessKey: "kc-ak-value", SecretKey: "kc-sk-value", APIToken: "kc-token-value"}
	if secrets != wantSecrets {
		t.Errorf("secrets = %+v, want %+v", secrets, wantSecrets)
	}
}

func TestEnvFilePermissionWarning(t *testing.T) {
	t.Run("0644 warns but loads", func(t *testing.T) {
		envPath := writeEnvFile(t, "EBK_AK=test-ak-from-file\n", 0o644)
		stderrBuf := captureStderr(t)
		yml := validBaseYAML(fmt.Sprintf(`
accessKeySource:
  type: envfile
  path: %s
  name: EBK_AK
`, envPath))
		_, secrets, err := Load(writeConfigFile(t, yml))
		if err != nil {
			t.Fatalf("Load must succeed despite 0644 mode (warn only): %v", err)
		}
		if secrets.AccessKey != "test-ak-from-file" {
			t.Errorf("AccessKey = %q, want test-ak-from-file", secrets.AccessKey)
		}
		out := stderrBuf.String()
		if !strings.Contains(out, "chmod") || !strings.Contains(out, "600") {
			t.Errorf("stderr warning must remind chmod 600, got: %q", out)
		}
		// Warning itself must never print the secret value.
		if strings.Contains(out, "test-ak-from-file") {
			t.Errorf("warning must not contain secret value: %q", out)
		}
	})

	t.Run("0600 produces no permission warning", func(t *testing.T) {
		envPath := writeEnvFile(t, "EBK_AK=test-ak-from-file\n", 0o600)
		stderrBuf := captureStderr(t)
		yml := validBaseYAML(fmt.Sprintf(`
accessKeySource:
  type: envfile
  path: %s
  name: EBK_AK
`, envPath))
		_, _, err := Load(writeConfigFile(t, yml))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if stderrBuf.Len() != 0 {
			t.Errorf("expected empty stderr for 0600 env file, got %q", stderrBuf.String())
		}
	})
}

func TestPlaintextCredentialsWarnAndResolve(t *testing.T) {
	const plainAK = "plaintext-ak-998877"
	const plainSK = "plaintext-sk-776655"
	const plainToken = "plaintext-token-554433"

	yml := validBaseYAML(fmt.Sprintf(`
accessKey: %s
secretKey: %s
apiToken: %s
`, plainAK, plainSK, plainToken))

	stderrBuf := captureStderr(t)
	_, secrets, err := Load(writeConfigFile(t, yml))
	if err != nil {
		t.Fatalf("Load with plaintext fallback failed: %v", err)
	}
	if secrets.AccessKey != plainAK || secrets.SecretKey != plainSK || secrets.APIToken != plainToken {
		t.Errorf("plaintext secrets not resolved correctly: %+v", secrets)
	}
	out := stderrBuf.String()
	if !strings.Contains(strings.ToLower(out), "plaintext") || !strings.Contains(out, "accessKeySource") {
		t.Errorf("expected plaintext warning suggesting credential references, got: %q", out)
	}
	for _, s := range []string{plainAK, plainSK, plainToken} {
		if strings.Contains(out, s) {
			t.Errorf("stderr warning must NOT echo plaintext secret %q", s)
		}
	}
}

func TestPlaintextSourceInteraction(t *testing.T) {
	t.Setenv("EBK_CONFIG_TEST_KEY", "env-ak-wins")

	// Plaintext present alongside a valid env source: source wins, plaintext still warns.
	stderrBuf := captureStderr(t)
	yml := validBaseYAML(`
accessKey: should-not-be-used-plain
accessKeySource:
  type: env
  name: EBK_CONFIG_TEST_KEY
`)
	_, secrets, err := Load(writeConfigFile(t, yml))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if secrets.AccessKey != "env-ak-wins" {
		t.Errorf("AccessKey = %q, want env source to take precedence", secrets.AccessKey)
	}
	if !strings.Contains(stderrBuf.String(), "plaintext") {
		t.Errorf("expected plaintext warning even when source overrides, got %q", stderrBuf.String())
	}

	// Optional apiToken can be omitted entirely without error.
	captureStderr(t)
	_, secrets, err = Load(writeConfigFile(t, validBaseYAML("accessKey: a\nsecretKey: b\n")))
	if err != nil {
		t.Fatalf("Load without apiToken failed: %v", err)
	}
	if secrets.APIToken != "" {
		t.Errorf("expected empty APIToken when omitted, got %q", secrets.APIToken)
	}
}

func TestRedact(t *testing.T) {
	ak := "test-AK-0123456789"
	sk := "test-SK-abcdefghij"
	token := "test-TOKEN-xyzxyz"

	msg := strings.Join([]string{
		"POST /transaction/add.json failed: signature=" + ak,
		"details: SecretKey=" + sk + " was rejected; retry with ak=" + ak,
		"Authorization: EBK " + token + " (token " + token + ")",
		"summary: ak/sk/token => " + ak + "/" + sk + "/" + token,
	}, "\n")

	got := Redact(msg, ak, sk, token)
	for _, s := range []string{ak, sk, token} {
		if strings.Contains(got, s) {
			t.Errorf("Redact left secret %q in output:\n%s", s, got)
		}
	}
	if strings.Count(got, "***") != 8 {
		t.Errorf("expected 8 occurrences of ***, got %d:\n%s", strings.Count(got, "***"), got)
	}

	// Method on ResolvedSecrets delegates to Redact.
	s := ResolvedSecrets{AccessKey: ak, SecretKey: sk, APIToken: token}
	if methodOut := s.Redact(msg); methodOut != got {
		t.Errorf("ResolvedSecrets.Redact mismatch:\ngot  %s\nwant %s", methodOut, got)
	}

	// Empty and whitespace-only secrets must be ignored.
	if out := Redact("hello world", "", " ", "\t\n", ""); out != "hello world" {
		t.Errorf("empty/whitespace secrets corrupted text: %q", out)
	}

	// Overlapping secrets: longer replaced first so no partial tail remains.
	if out := Redact("value=secret-long-123", "secret-long", "secret-long-123"); strings.Contains(out, "123") {
		t.Errorf("overlapping secret left tail: %q", out)
	}
}

func TestExpandHome(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("UserHomeDir: %v", err)
	}
	cases := []struct {
		in   string
		want string
	}{
		{"~", home},
		{"~/foo/bar.yaml", filepath.Join(home, "foo/bar.yaml")},
		{"~/.config/ebk-sync/credentials.env", filepath.Join(home, ".config/ebk-sync/credentials.env")},
		{"/absolute/path", "/absolute/path"},
		{"relative/path", "relative/path"},
		{"~otheruser/file", "~otheruser/file"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := ExpandHome(tc.in); got != tc.want {
			t.Errorf("ExpandHome(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestLoadMissingConfigFile(t *testing.T) {
	_, secrets, err := Load(filepath.Join(t.TempDir(), "does-not-exist.yaml"))
	if err == nil {
		t.Fatal("expected error for missing config file")
	}
	if secrets != (ResolvedSecrets{}) {
		t.Errorf("expected zero secrets on error, got %+v", secrets)
	}
}
