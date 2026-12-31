package ezapi

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"strconv"
)

// Outcome represents the D20 tri-state classification of an upstream write result.
// It is a string enum so logs and serialized debug output are self-describing and
// never collide with a zero-int default.
type Outcome string

const (
	// OutcomeSuccess means the server deterministically committed the write
	// (HTTP 200 + JSON object with "success":true, or a "result" object without "success":false).
	OutcomeSuccess Outcome = "success"
	// OutcomeFailed means the server deterministically rejected the request
	// (HTTP 400-499 + JSON object containing a numeric integer "errorCode").
	OutcomeFailed Outcome = "failed"
	// OutcomeUnknown means the write may or may not have happened (timeout, EOF,
	// connection reset/refused, HTTP 5xx, non-JSON/HTML body, HTTP 200 with success:false, etc.).
	// Callers MUST NOT blindly auto-resubmit an OutcomeUnknown write.
	OutcomeUnknown Outcome = "unknown"
)

// String returns the string value of the outcome.
func (o Outcome) String() string {
	return string(o)
}

// Error codes computed with upstream formula from pkg/errs/error.go:73-75:
//
//	Code = int32(Category)*100000 + SubCategory*1000 + Index
//
// with CATEGORY_SYSTEM=1, CATEGORY_NORMAL=2 (pkg/errs/error.go:12-13) and
// NormalSubcategoryGlobal=0, NormalSubcategoryUser=1, NormalSubcategoryToken=2,
// NormalSubcategoryAccount=4, NormalSubcategoryTransaction=5,
// NormalSubcategoryCategory=6, NormalSubcategoryPicture=11 (pkg/errs/error.go:28-39).
// System subcategory default is SystemSubcategoryDefault=0 (pkg/errs/error.go:18).
const (
	// Token / auth subcategory (NormalSubcategoryToken=2) -> all codes 202000..202099.
	// Sources: pkg/errs/token.go:9-25.
	ErrCodeUnauthorizedAccess  = 202001 // pkg/errs/token.go:10 ErrUnauthorizedAccess (sub 2, idx 1, HTTP 401)
	ErrCodeCurrentTokenExpired = 202003 // pkg/errs/token.go:12 ErrCurrentTokenExpired (sub 2, idx 3, HTTP 401)
	ErrCodeInvalidToken        = 202007 // pkg/errs/token.go:16 ErrInvalidToken (sub 2, idx 7, HTTP 400 — NOT 401!)
	ErrCodeAPITokenNotEnabled  = 202015 // pkg/errs/token.go:24 ErrAPITokenNotEnabled (sub 2, idx 15, HTTP 403)

	// Global / system codes.
	ErrCodeIncompleteOrIncorrectSubmission = 200000 // pkg/errs/global.go:10 ErrIncompleteOrIncorrectSubmission (sub 0, idx 0, HTTP 400; also validator failures via NewIncompleteOrIncorrectSubmissionError)
	ErrCodeOperationFailed                 = 200001 // pkg/errs/global.go:11 ErrOperationFailed (sub 0, idx 1, HTTP 500 -> D20 OutcomeUnknown even with JSON errorCode!)
	ErrCodeClientTimezoneOffsetInvalid     = 200008 // pkg/errs/global.go:18 ErrClientTimezoneOffsetInvalid (sub 0, idx 8, HTTP 400)
	ErrCodeExceedMaxUploadFileSize         = 200017 // pkg/errs/global.go:27 ErrExceedMaxUploadFileSize (sub 0, idx 17, HTTP 400)
	ErrCodeRepeatedRequest                 = 200019 // pkg/errs/global.go:29 ErrRepeatedRequest (sub 0, idx 19, HTTP 400)
	ErrCodeApiNotFound                     = 100001 // pkg/errs/system.go:8 ErrApiNotFound (CATEGORY_SYSTEM=1, sub 0, idx 1, HTTP 404)
	ErrCodeImageTypeNotSupported           = 100006 // pkg/errs/system.go:13 ErrImageTypeNotSupported (CATEGORY_SYSTEM=1, sub 0, idx 6, HTTP 400)

	// Transaction codes (NormalSubcategoryTransaction=5) -> pkg/errs/transaction.go.
	ErrCodeTooMuchTransactionInOneSecond = 205007 // pkg/errs/transaction.go:14 ErrTooMuchTransactionInOneSecond (sub 5, idx 7, HTTP 400)
	ErrCodeAmountInvalid                 = 205045 // pkg/errs/transaction.go:52 ErrAmountInvalid (sub 5, idx 45, HTTP 400)

	// Balance-modification codes (pkg/errs/transaction.go).
	ErrCodeBalanceModificationCannotAddWhenNotEmpty = 205010 // pkg/errs/transaction.go:17 ErrBalanceModificationTransactionCannotAddWhenNotEmpty (sub 5, idx 10, HTTP 400)
	ErrCodeBeforeBalanceModification                = 205028 // pkg/errs/transaction.go:35 ErrCannotAddTransactionBeforeBalanceModificationTransaction (sub 5, idx 28, HTTP 400)

	// Account / category codes.
	ErrCodeAccountNotFound       = 204001 // pkg/errs/account.go:8 ErrAccountNotFound (sub 4, idx 1, HTTP 400)
	ErrCodeSourceAccountNotFound = 204011 // pkg/errs/account.go:17 ErrSourceAccountNotFound (sub 4, idx 11, HTTP 400)
	ErrCodeCategoryNotFound      = 206001 // pkg/errs/transaction_category.go:8 ErrTransactionCategoryNotFound (sub 6, idx 1, HTTP 400)

	// Transaction picture codes (NormalSubcategoryPicture=11) -> pkg/errs/transaction_picture.go.
	ErrCodeTransactionPictureNotFound      = 211001 // pkg/errs/transaction_picture.go:8 ErrTransactionPictureNotFound (sub 11, idx 1, HTTP 400; also returned by remove_unused for already-linked/deleted picture, see pkg/services/transaction_pictures.go:246-251)
	ErrCodeNoTransactionPicture            = 211002 // pkg/errs/transaction_picture.go:9 ErrNoTransactionPicture (sub 11, idx 2, HTTP 400)
	ErrCodeExceedMaxTransactionPictureSize = 211006 // pkg/errs/transaction_picture.go:13 ErrExceedMaxTransactionPictureFileSize (sub 11, idx 6, HTTP 400)
)

// IsAuthErrorCode reports whether code belongs to the token/auth error subcategory
// (NormalSubcategoryToken=2 -> 202000..202099 per pkg/errs/error.go:30 and pkg/errs/token.go:9-25).
// User-password (201000-201002) and 2FA (203000-203005) login errors always carry HTTP 401
// (pkg/errs/user.go:9-11, pkg/errs/twofactor_authorization.go:7-12) and are caught via statusCode==401.
func IsAuthErrorCode(code int) bool {
	return code >= 202000 && code < 202100
}

// IsBeforeBalanceModificationErrCode reports whether code is
// ErrCannotAddTransactionBeforeBalanceModificationTransaction (205028).
func IsBeforeBalanceModificationErrCode(code int) bool {
	return code == ErrCodeBeforeBalanceModification
}

// Result is the unified outcome of calling one of the backend write endpoints.
//
// Field semantics:
//   - MainServerID / TimeSequenceID / ServerTimeSec / RelatedServerID are populated ONLY on OutcomeSuccess.
//     Upstream TransactionInfoResponse (pkg/models/transaction.go:429-451, ToTransactionInfoResponse :650-699):
//     id              -> string (json:"id,string"), main leg transaction_id
//     timeSequenceId  -> string (json:"timeSequenceId,string"), transaction_time in MILLISECONDS
//     time            -> number (json:"time"), Unix time in SECONDS (transaction_time/1000, pkg/utils/datetimes.go:530-532)
//     TransactionInfoResponse has NO relatedTransaction / relatedId field upstream; RelatedServerID is
//     parsed defensively if present and otherwise stays "" (C08 obtains relatedServerId from D14 BuildAckFields).
//   - PictureID / OriginalURL are populated on OutcomeSuccess when result contains pictureId/originalUrl
//     (UploadPicture: pkg/models/transaction_picture_info.go:29-32). MainServerID is intentionally NOT set from
//     pictureId so MainServerID unambiguously means a transaction/server primary id.
//   - ErrorCode and ErrorMessage are populated ONLY on OutcomeFailed (4xx + numeric errorCode). On OutcomeUnknown
//     (e.g. HTTP 500 carrying errorCode=200001, or HTTP 200 with success:false) ErrorCode stays 0 and RawBody keeps
//     the full original response bytes for diagnostics. Callers must branch on Outcome, never on ErrorCode alone.
//   - AuthError is true on OutcomeFailed when status is 401/403 or errorCode is in 202000..202099, AND is also set
//     true on bare HTTP 401/403 (e.g. HTML/empty proxy error page where Outcome is OutcomeUnknown per D20) so callers
//     can surface an auth alert without ever auto-refreshing tokens or panicking.
type Result struct {
	Outcome         Outcome
	StatusCode      int
	MainServerID    string
	RelatedServerID string
	TimeSequenceID  string
	ServerTimeSec   int64
	ErrorCode       int
	ErrorMessage    string
	RawBody         []byte
	Err             error
	AuthError       bool
	PictureID       string
	OriginalURL     string
}

// Classify implements the D20 response classifier (pure, no I/O, never retries):
//
//  1. transportErr != nil or timeout == true -> OutcomeUnknown (RawBody copies body, Err = transportErr).
//  2. HTTP 200 AND body is a single valid JSON object AND (success == true OR (result is a JSON object AND success != false))
//     -> OutcomeSuccess (populates MainServerID, TimeSequenceID, ServerTimeSec, RelatedServerID, PictureID, OriginalURL).
//  3. HTTP 400-499 AND body is a JSON object AND "errorCode" is a numeric integer JSON value
//     (json.Number / float64 integer; JSON string "202001" does NOT count)
//     -> OutcomeFailed (sets ErrorCode, ErrorMessage, AuthError).
//  4. Everything else -> OutcomeUnknown (HTTP 500 even with JSON errorCode, HTTP 200 success:false,
//     4xx HTML/plain/empty/missing or non-numeric errorCode, non-object JSON, etc.).
//     AuthError is still true when statusCode is 401 or 403 so auth failures on non-JSON error pages remain visible.
func Classify(statusCode int, body []byte, transportErr error, timeout bool) Result {
	res := Result{
		StatusCode: statusCode,
		RawBody:    bytes.Clone(body),
		Err:        transportErr,
		AuthError:  statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden,
		Outcome:    OutcomeUnknown,
	}

	if transportErr != nil || timeout {
		return res
	}

	m, ok := parseStrictJSONObject(body)
	if !ok {
		return res
	}

	if statusCode == http.StatusOK {
		successFlag := false
		successIsFalse := false
		if b, exists := m["success"].(bool); exists {
			if b {
				successFlag = true
			} else {
				successIsFalse = true
			}
		}

		resObj, resultIsObject := m["result"].(map[string]any)
		if successFlag || (resultIsObject && !successIsFalse) {
			res.Outcome = OutcomeSuccess
			if resultIsObject {
				res.MainServerID = valueToIDString(resObj["id"])
				res.TimeSequenceID = valueToIDString(resObj["timeSequenceId"])
				if sec, ok := valueToInt64(resObj["time"]); ok {
					res.ServerTimeSec = sec
				}
				if relObj, ok := resObj["relatedTransaction"].(map[string]any); ok {
					res.RelatedServerID = valueToIDString(relObj["id"])
				}
				if res.RelatedServerID == "" {
					res.RelatedServerID = valueToIDString(resObj["relatedId"])
				}
				res.PictureID = valueToIDString(resObj["pictureId"])
				if s, ok := resObj["originalUrl"].(string); ok {
					res.OriginalURL = s
				}
			}
			return res
		}
	}

	if statusCode >= 400 && statusCode <= 499 {
		if code, ok := valueToIntStrictNumber(m["errorCode"]); ok {
			res.Outcome = OutcomeFailed
			res.ErrorCode = code
			if msg, ok := m["errorMessage"].(string); ok {
				res.ErrorMessage = msg
			} else if msg, ok := m["message"].(string); ok {
				res.ErrorMessage = msg
			}
			res.AuthError = res.AuthError || IsAuthErrorCode(code)
		}
	}

	return res
}

// parseStrictJSONObject decodes body as exactly one JSON object using json.Number
// (so 64-bit IDs such as 9007199254740993 are never rounded through float64).
// Trailing non-whitespace bytes, null, arrays, strings or numbers at top level are rejected.
func parseStrictJSONObject(body []byte) (map[string]any, bool) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()

	var top any
	if err := dec.Decode(&top); err != nil {
		return nil, false
	}

	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, false
	}

	m, ok := top.(map[string]any)
	if !ok || m == nil {
		return nil, false
	}
	return m, true
}

// valueToIntStrictNumber converts JSON numeric values (json.Number or integral float64)
// to int. Strings such as "205028" and non-integers such as 205028.5 are rejected per D20.
func valueToIntStrictNumber(v any) (int, bool) {
	switch n := v.(type) {
	case json.Number:
		if i64, err := strconv.ParseInt(n.String(), 10, 64); err == nil {
			return int64ToInt(i64)
		}
		f, err := strconv.ParseFloat(n.String(), 64)
		if err != nil || math.Trunc(f) != f {
			return 0, false
		}
		return floatToInt(f)
	case float64:
		if math.Trunc(n) != n {
			return 0, false
		}
		return floatToInt(n)
	default:
		return 0, false
	}
}

func int64ToInt(v int64) (int, bool) {
	i := int(v)
	if int64(i) != v {
		return 0, false
	}
	return i, true
}

func floatToInt(f float64) (int, bool) {
	if f < -9.223372036854775808e18 || f >= 9.223372036854775808e18 {
		return 0, false
	}
	return int64ToInt(int64(f))
}

// valueToIDString converts a JSON string or integer number to an exact decimal string
// without float64 precision loss for large int64 IDs.
func valueToIDString(v any) string {
	switch s := v.(type) {
	case string:
		return s
	case json.Number:
		raw := s.String()
		if isDecimalDigits(raw) {
			return raw
		}
		if f, err := strconv.ParseFloat(raw, 64); err == nil && math.Trunc(f) == f {
			return strconv.FormatFloat(f, 'f', -1, 64)
		}
		return ""
	case float64:
		if math.Trunc(s) == s {
			return strconv.FormatFloat(s, 'f', -1, 64)
		}
		return ""
	case int64:
		return strconv.FormatInt(s, 10)
	case int:
		return strconv.Itoa(s)
	default:
		return ""
	}
}

func isDecimalDigits(s string) bool {
	if s == "" {
		return false
	}
	start := 0
	if s[0] == '-' || s[0] == '+' {
		if len(s) == 1 || s[0] == '+' {
			return false
		}
		start = 1
	}
	for i := start; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func valueToInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case json.Number:
		if i64, err := n.Int64(); err == nil {
			return i64, true
		}
		if f, err := n.Float64(); err == nil && math.Trunc(f) == f {
			return int64(f), true
		}
		return 0, false
	case float64:
		if math.Trunc(n) == n {
			return int64(n), true
		}
		return 0, false
	case string:
		i64, err := strconv.ParseInt(n, 10, 64)
		if err != nil {
			return 0, false
		}
		return i64, true
	case int64:
		return n, true
	case int:
		return int64(n), true
	default:
		return 0, false
	}
}

// RowDataLite is the minimal projection of a transaction row needed for the
// MODIFY_BALANCE precheck. TransactionTime is in milliseconds (transaction.transaction_time).
type RowDataLite struct {
	Type            int
	Deleted         bool
	AccountID       string
	TransactionTime int64
}

// ExtractModifyBalanceBlockers reports whether adding a non-MODIFY_BALANCE transaction
// at payloadTimeSec (Unix seconds) on sourceAccountID (and destAccountID for transfers)
// would be rejected by the upstream before-balance-modification check.
//
// Exact mirror of the SQL predicate in pkg/services/transactions.go:2758-2762
// (note: line 2759/2761 cited in the task spec are in pkg/services/transactions.go,
// NOT pkg/api/transactions.go):
//
//	uid=? AND deleted=0 AND type=1 (TRANSACTION_DB_TYPE_MODIFY_BALANCE)
//	AND (account_id=source OR account_id=dest [when source!=dest / dest given])
//	AND transaction_time >= payloadTimeSec*1000
//
// Boundary: modify.transaction_time == payloadTimeSec*1000 IS blocked (SQL >=), while
// modify.transaction_time < payloadTimeSec*1000 is allowed. Soft-deleted rows never block.
func ExtractModifyBalanceBlockers(rows []RowDataLite, payloadTimeSec int64, sourceAccountID, destAccountID string) bool {
	thresholdMs := payloadTimeSec * 1000
	for _, r := range rows {
		if r.Deleted || r.Type != 1 {
			continue
		}
		matchesSource := sourceAccountID != "" && r.AccountID == sourceAccountID
		matchesDest := destAccountID != "" && r.AccountID == destAccountID
		if !matchesSource && !matchesDest {
			continue
		}
		if r.TransactionTime >= thresholdMs {
			return true
		}
	}
	return false
}
