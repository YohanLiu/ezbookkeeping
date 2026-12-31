package s3

import (
	"fmt"
	"strconv"
	"strings"
)

// All functions in this file construct or parse RELATIVE keys only:
// they never include or strip a bucket's rootPrefix. Client methods take and
// return these relative keys and apply rootPrefix internally.

// ValidateDeviceID reports whether dev is non-empty and consists solely of
// ASCII letters, digits, '_' or '-' ([A-Za-z0-9_-]+). In particular ':', '/',
// '.', whitespace, control characters and non-ASCII characters are rejected.
func ValidateDeviceID(dev string) bool {
	if dev == "" {
		return false
	}
	for i := 0; i < len(dev); i++ {
		c := dev[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' {
			continue
		}
		return false
	}
	return true
}

func isFixedDigits(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < n; i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isRand4(s string) bool {
	if len(s) != 4 {
		return false
	}
	for i := 0; i < 4; i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		return false
	}
	return true
}

// ManifestKey returns the relative key of the protocol manifest: "manifest.json".
func ManifestKey() string { return "manifest.json" }

// DaemonStateKey returns the relative key of the daemon high-water mark file:
// "daemon_state.json".
func DaemonStateKey() string { return "daemon_state.json" }

// DeviceStateKey returns "device_state/<dev>.json" for a device high-water mark.
// Callers should validate dev with ValidateDeviceID beforehand.
func DeviceStateKey(dev string) string {
	return "device_state/" + dev + ".json"
}

// DeviceStatePrefix returns "device_state/" for listing all device state files.
func DeviceStatePrefix() string { return "device_state/" }

// OutboxKey returns "outbox/<dev>/<seq:012d>.json".
func OutboxKey(dev string, seq int64) string {
	return "outbox/" + dev + "/" + formatZeroPadded(seq, 12) + ".json"
}

// OutboxPrefix returns "outbox/<dev>/" for listing one device's outbox objects.
func OutboxPrefix(dev string) string {
	return "outbox/" + dev + "/"
}

// AckKey returns "acks/<dev>/<seq:012d>.json".
func AckKey(dev string, seq int64) string {
	return "acks/" + dev + "/" + formatZeroPadded(seq, 12) + ".json"
}

// AckPrefix returns "acks/<dev>/" for listing one device's ack objects.
func AckPrefix(dev string) string {
	return "acks/" + dev + "/"
}

// AcksPrefix returns "acks/" for listing ack objects across all devices.
func AcksPrefix() string { return "acks/" }

// ConfirmKey returns "confirm/<dev>/<tsMs:013d>-<rand4>.json".
// rand4 is expected to be 4 ASCII alphanumeric characters.
func ConfirmKey(dev string, tsMs int64, rand4 string) string {
	return "confirm/" + dev + "/" + formatZeroPadded(tsMs, 13) + "-" + rand4 + ".json"
}

// ConfirmPrefix returns "confirm/" for listing all confirm objects.
func ConfirmPrefix() string { return "confirm/" }

// ConfirmDevicePrefix returns "confirm/<dev>/" for listing one device's confirms.
func ConfirmDevicePrefix(dev string) string {
	return "confirm/" + dev + "/"
}

// ChangesKey returns "changes/<batchSeq:012d>-<tsMs:013d>.json".
func ChangesKey(batchSeq, tsMs int64) string {
	return "changes/" + formatZeroPadded(batchSeq, 12) + "-" + formatZeroPadded(tsMs, 13) + ".json"
}

// ChangesPrefix returns "changes/" for listing change batches.
func ChangesPrefix() string { return "changes/" }

// BootstrapKey returns "snapshot/bootstrap-<tsMs:013d>.json.gz".
func BootstrapKey(tsMs int64) string {
	return "snapshot/bootstrap-" + formatZeroPadded(tsMs, 13) + ".json.gz"
}

// BootstrapPrefix returns "snapshot/" for listing bootstrap snapshots.
func BootstrapPrefix() string { return "snapshot/" }

// StagingPictureKey returns "staging_pictures/<dev>/<uuid>.<ext>".
// Leading dots on ext are stripped so both "jpg" and ".jpg" produce the same key.
func StagingPictureKey(dev, uuid, ext string) string {
	ext = strings.TrimLeft(ext, ".")
	return "staging_pictures/" + dev + "/" + uuid + "." + ext
}

// StagingPicturePrefix returns "staging_pictures/<dev>/" for one device's staging pictures.
func StagingPicturePrefix(dev string) string {
	return "staging_pictures/" + dev + "/"
}

// StagingPicturesPrefix returns "staging_pictures/" for listing all staging pictures.
func StagingPicturesPrefix() string { return "staging_pictures/" }

func formatZeroPadded(v int64, width int) string {
	return fmt.Sprintf("%0*d", width, v)
}

func parseSeqKey(relKey, dirPrefix string) (dev string, seq int64, ok bool) {
	rest, found := strings.CutPrefix(relKey, dirPrefix)
	if !found {
		return "", 0, false
	}
	dev, file, found := strings.Cut(rest, "/")
	if !found || strings.Contains(file, "/") || !ValidateDeviceID(dev) {
		return "", 0, false
	}
	stem, found := strings.CutSuffix(file, ".json")
	if !found || !isFixedDigits(stem, 12) {
		return "", 0, false
	}
	n, err := strconv.ParseInt(stem, 10, 64)
	if err != nil || n <= 0 {
		return "", 0, false
	}
	return dev, n, true
}

// ParseOutboxKey strictly parses a relative outbox key of the exact form
// "outbox/<dev>/<12 ASCII digits>.json" with ValidateDeviceID(dev) and seq > 0.
// It rejects 11/13-digit sequences, non-digits, zero seq, missing/wrong suffix,
// extra path segments, embedded rootPrefix and malformed device IDs.
func ParseOutboxKey(relKey string) (dev string, seq int64, ok bool) {
	return parseSeqKey(relKey, "outbox/")
}

// ParseAckKey strictly parses a relative ack key of the exact form
// "acks/<dev>/<12 ASCII digits>.json" with the same rules as ParseOutboxKey.
func ParseAckKey(relKey string) (dev string, seq int64, ok bool) {
	return parseSeqKey(relKey, "acks/")
}

// ParseChangesKey parses a strict relative changes key
// "changes/<12 digits>-<13 digits>.json" and returns the numeric batchSeq.
// The complete relative key is the input relKey itself; use ParseChangesKeyFull
// when the timestamp is also needed.
func ParseChangesKey(relKey string) (batchSeq int64, ok bool) {
	batchSeq, _, ok = ParseChangesKeyFull(relKey)
	return batchSeq, ok
}

// ParseChangesKeyFull parses "changes/<12 digits>-<13 digits>.json" and returns
// both numeric batchSeq and tsMs. Only exact ASCII digit counts and a single
// '-' separator with a '.json' suffix are accepted; extra path segments or an
// embedded rootPrefix are rejected.
func ParseChangesKeyFull(relKey string) (batchSeq int64, tsMs int64, ok bool) {
	rest, found := strings.CutPrefix(relKey, "changes/")
	if !found || strings.Contains(rest, "/") {
		return 0, 0, false
	}
	stem, found := strings.CutSuffix(rest, ".json")
	if !found || len(stem) != 26 || stem[12] != '-' {
		return 0, 0, false
	}
	bSeqStr, tsStr := stem[:12], stem[13:]
	if !isFixedDigits(bSeqStr, 12) || !isFixedDigits(tsStr, 13) {
		return 0, 0, false
	}
	bSeq, err := strconv.ParseInt(bSeqStr, 10, 64)
	if err != nil {
		return 0, 0, false
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return 0, 0, false
	}
	return bSeq, ts, true
}

// VerifyChangesKeyBatchSeq reports whether relKey is a valid changes key and
// its filename's 12-digit batchSeq equals expectedBatchSeq.
func VerifyChangesKeyBatchSeq(relKey string, expectedBatchSeq int64) bool {
	batchSeq, _, ok := ParseChangesKeyFull(relKey)
	return ok && batchSeq == expectedBatchSeq
}

// ParseConfirmKey strictly parses "confirm/<dev>/<13 digits>-<rand4>.json"
// where dev passes ValidateDeviceID and rand4 is 4 ASCII alphanumerics.
func ParseConfirmKey(relKey string) (dev string, tsMs int64, rand4 string, ok bool) {
	rest, found := strings.CutPrefix(relKey, "confirm/")
	if !found {
		return "", 0, "", false
	}
	dev, file, found := strings.Cut(rest, "/")
	if !found || strings.Contains(file, "/") || !ValidateDeviceID(dev) {
		return "", 0, "", false
	}
	stem, found := strings.CutSuffix(file, ".json")
	if !found || len(stem) != 18 || stem[13] != '-' {
		return "", 0, "", false
	}
	tsStr, rand := stem[:13], stem[14:]
	if !isFixedDigits(tsStr, 13) || !isRand4(rand) {
		return "", 0, "", false
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return "", 0, "", false
	}
	return dev, ts, rand, true
}

// ParseDeviceStateKey parses "device_state/<dev>.json" where dev passes
// ValidateDeviceID, and returns dev.
func ParseDeviceStateKey(relKey string) (dev string, ok bool) {
	rest, found := strings.CutPrefix(relKey, "device_state/")
	if !found || strings.Contains(rest, "/") {
		return "", false
	}
	stem, found := strings.CutSuffix(rest, ".json")
	if !found || !ValidateDeviceID(stem) {
		return "", false
	}
	return stem, true
}
