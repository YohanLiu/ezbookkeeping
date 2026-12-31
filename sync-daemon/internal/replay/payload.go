package replay

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strconv"
	"strings"
	"time"

	"sync-daemon/internal/protocol"
)

const (
	// c07MaxPayloadTimeSec is the exclusive upper bound for payload.time (Unix seconds).
	// Values >= 1e11 are rejected to guard against accidental millisecond timestamps.
	c07MaxPayloadTimeSec int64 = 1e11
	// c07MaxUTCOffsetMin bounds timezone offsets to [-840, 840] minutes (UTC-14 .. UTC+14).
	c07MinUTCOffsetMin = -840
	c07MaxUTCOffsetMin = 840
)

// PreparedItem is a transaction ready for C08 ExecutePreparedBatch.
//
// Contract between C07, C08, and C09:
//   - When the outbox has NO offlinePictures (or pictures were resolved without
//     C07 holding an in_flight claim), InFlightClaimed is false and C08 claims
//     in_flight(stage='transaction', state='posting') itself before POSTing.
//   - When C07 prepared offlinePictures and finished them, C07 has ALREADY
//     atomically switched the existing (device_id, seq) in_flight row to
//     stage='transaction', state='posting' with payload_json == string(FinalPayload)
//     and payload_hash == FinalPayloadHash, and sets InFlightClaimed=true so C08
//     does NOT call ClaimInFlight again (no release/reclaim window).
type PreparedItem struct {
	OutboxKey          string                  `json:"-"`
	DeviceID           string                  `json:"deviceId"`
	Seq                int64                   `json:"seq"`
	Envelope           protocol.OutboxEnvelope `json:"envelope"`
	FinalPayload       []byte                  `json:"finalPayload"`
	FinalPayloadHash   string                  `json:"finalPayloadHash"`
	UploadedPictureIDs []string                `json:"uploadedPictureIds"`
	LocalID            string                  `json:"localId"`
	RelatedLocalID     *string                 `json:"relatedLocalId"`
	UTCOffsetMin       int                     `json:"utcOffsetMin"`
	ReqTimeSec         int64                   `json:"reqTimeSec"`
	InFlightClaimed    bool                    `json:"inFlightClaimed"`
}

// BuildFinalPayload builds the final transaction request JSON bytes and its
// lowercase hex sha256 hash from rawPayload and ordered server picture IDs.
//
// It NEVER mutates rawPayload: a new top-level map[string]any is shallow-copied
// (slice/map values are copied as references, which is sufficient since we only
// replace top-level "pictureIds"). "pictureIds" is always forced to a non-nil
// []string so json.Marshal emits [] (never null) when pictureIDs is empty or nil.
// "clientSessionId" must already be present and non-empty in rawPayload (the
// caller fills env.ClientSessionID first if needed); otherwise an error is
// returned.
func BuildFinalPayload(rawPayload map[string]any, pictureIDs []string) ([]byte, string, error) {
	m := make(map[string]any, len(rawPayload)+1)
	for k, v := range rawPayload {
		m[k] = v
	}

	cs, ok := m["clientSessionId"].(string)
	if !ok || strings.TrimSpace(cs) == "" {
		return nil, "", fmt.Errorf("replay: BuildFinalPayload: missing or empty clientSessionId in payload")
	}

	// Non-nil slice copy so nil pictureIDs also marshals to JSON [] rather than null.
	m["pictureIds"] = append([]string{}, pictureIDs...)

	b, err := json.Marshal(m)
	if err != nil {
		return nil, "", fmt.Errorf("replay: BuildFinalPayload: marshal final payload: %w", err)
	}
	sum := sha256.Sum256(b)
	return b, hex.EncodeToString(sum[:]), nil
}

// ExtractPayloadTimeSec extracts payload["time"] as Unix seconds, accepting
// float64 (integer only), int64, int, json.Number, or base-10 string integers.
// It requires 0 < timeSec < 1e11 (rejecting zero, negative, fractional, and
// millisecond values). Returns an error and never panics on bad input.
func ExtractPayloadTimeSec(payload map[string]any) (int64, error) {
	if payload == nil {
		return 0, fmt.Errorf("replay: ExtractPayloadTimeSec: nil payload")
	}
	raw, ok := payload["time"]
	if !ok {
		return 0, fmt.Errorf("replay: ExtractPayloadTimeSec: missing time field")
	}
	sec, ok := c07toInt64Strict(raw)
	if !ok {
		return 0, fmt.Errorf("replay: ExtractPayloadTimeSec: time is not an integer (%T: %v)", raw, raw)
	}
	if sec <= 0 || sec >= c07MaxPayloadTimeSec {
		return 0, fmt.Errorf("replay: ExtractPayloadTimeSec: time %d out of Unix-seconds range (0, %d)", sec, c07MaxPayloadTimeSec)
	}
	return sec, nil
}

// ExtractUTCOffset extracts payload["utcOffset"] as integer minutes in [-840, 840].
// When missing, non-integer, or out of range, it logs a warning and falls back to
// the local machine's timezone offset (time.Now().Zone() seconds / 60). Never panics.
func ExtractUTCOffset(payload map[string]any) int {
	if payload != nil {
		if raw, ok := payload["utcOffset"]; ok {
			if v, ok := c07toInt64Strict(raw); ok && v >= c07MinUTCOffsetMin && v <= c07MaxUTCOffsetMin {
				return int(v)
			}
			_, offSec := time.Now().Zone()
			log.Printf("replay: warning: invalid payload utcOffset %v (%T), falling back to local offset %d min", raw, raw, offSec/60)
			return offSec / 60
		}
	}
	_, offSec := time.Now().Zone()
	log.Printf("replay: warning: missing payload utcOffset, falling back to local offset %d min", offSec/60)
	return offSec / 60
}

// c07toInt64Strict converts numeric/string values to int64 only when they represent
// an exact base-10 integer (no fractional part, no float overflow, no NaN/Inf).
func c07toInt64Strict(v any) (int64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || math.Trunc(n) != n {
			return 0, false
		}
		// Guard int64 conversion bounds (-2^63 inclusive, 2^63 exclusive).
		if n < -9223372036854775808.0 || n >= 9223372036854775808.0 {
			return 0, false
		}
		return int64(n), true
	case int:
		return int64(n), true
	case int64:
		return n, true
	case int32:
		return int64(n), true
	case json.Number:
		i, err := strconv.ParseInt(strings.TrimSpace(n.String()), 10, 64)
		if err != nil {
			return 0, false
		}
		return i, true
	case string:
		s := strings.TrimSpace(n)
		if s == "" {
			return 0, false
		}
		i, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return 0, false
		}
		return i, true
	default:
		return 0, false
	}
}

// c07sha256Hex returns lowercase hex sha256 of b.
func c07sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
