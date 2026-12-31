package snapshot

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

// RowData is one mirror table row encoded per task §2.2:
//   - kind 'id'       -> decimal string (exact 63-bit int64, never float64-rounded), or nil when SQL NULL
//   - kind 'bool'     -> bool (v != 0), or nil when SQL NULL
//   - kind 'int'      -> int64 (integer semantics for amount/time/enums), float64 for REAL columns
//     (geo_longitude/geo_latitude, and integral floats marshal identically to int64), or nil when SQL NULL
//   - kind 'text'     -> UTF-8 string, or nil when SQL NULL
//   - kind 'blobText' -> UTF-8 string decoded from raw BLOB bytes (byte-exact roundtrip), or nil when SQL NULL
//
// Keys are snake_case column names. NULL columns are present with value nil and serialize as JSON `null`
// (never omitted), so RowHash is a total function over all selected columns.
type RowData map[string]any

// Snapshot maps logical mirror table name -> (recordId decimal string -> RowData).
// Defined here in P04 so C06's reader.go reuses it in the same package without redeclaring.
type Snapshot map[string]map[string]RowData

// RowScanner matches *sql.Rows, *sql.Row and test mocks with `Scan(...any) error`.
// Identical to `interface{ Scan(...any) error }` (Go interfaces are structural).
type RowScanner interface {
	Scan(dest ...any) error
}

// canonicalJSON serializes v to canonical JSON bytes matching TS A01 canonicalJson byte-for-byte:
//   - object keys sorted recursively with sort.Strings (matches JS .sort() for these keys), no whitespace;
//   - nil -> null (map keys with nil values are NOT omitted);
//   - strings escaped exactly like JS JSON.stringify: `"`, `\`, \b, \f, \n, \r, \t, and other runes < 0x20 as
//     lowercase-hex \u00xx; `<`, `>`, `&`, non-ASCII UTF-8, U+2028 and U+2029 are NEVER escaped;
//   - finite numbers formatted like JS String(n) (integral values without `.0`, `-0` as `0`, fixed notation for
//     [1e-6, 1e21), scientific with explicit `+`/`-` sign and unpadded exponent outside that range);
//   - NaN/Inf, circular references and unsupported types return an error (never panic).
func canonicalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := encodeCanonicalValue(&buf, v, make(map[string]bool), 0); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// CanonicalJSON is the exported wrapper of canonicalJSON for C10/C11 and tests.
func CanonicalJSON(v any) ([]byte, error) {
	return canonicalJSON(v)
}

// SHA256HexBytes returns the lowercase hex SHA-256 digest of b.
func SHA256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// SHA256HexString returns the lowercase hex SHA-256 digest of the UTF-8 bytes of s.
func SHA256HexString(s string) string {
	return SHA256HexBytes([]byte(s))
}

// RowHash returns sha256Hex(CanonicalJSON(row)) — the row fingerprint used by Diff and snapshot_row_hash.
// Returns "" only if row contains non-canonicalizable values (never happens for RowData built from SQLite).
func RowHash(row RowData) string {
	b, err := canonicalJSON(row)
	if err != nil {
		return ""
	}
	return SHA256HexBytes(b)
}

const canonicalJSONMaxDepth = 1000

func encodeCanonicalValue(buf *bytes.Buffer, v any, ancestors map[string]bool, depth int) error {
	if depth > canonicalJSONMaxDepth {
		return errors.New("snapshot: canonicalJSON exceeded max nesting depth (possible circular reference)")
	}

	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
		return nil
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return nil
	case string:
		appendCanonicalJSONString(buf, val)
		return nil
	case []byte:
		// []byte in canonical values is treated as UTF-8 string (consistent with blobText).
		appendCanonicalJSONString(buf, string(val))
		return nil
	case int:
		buf.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int8:
		buf.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int16:
		buf.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int32:
		buf.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int64:
		buf.WriteString(strconv.FormatInt(val, 10))
		return nil
	case uint:
		buf.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint8:
		buf.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint16:
		buf.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint32:
		buf.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint64:
		buf.WriteString(strconv.FormatUint(val, 10))
		return nil
	case float32:
		s, err := formatCanonicalFloat(float64(val))
		if err != nil {
			return err
		}
		buf.WriteString(s)
		return nil
	case float64:
		s, err := formatCanonicalFloat(val)
		if err != nil {
			return err
		}
		buf.WriteString(s)
		return nil
	case json.Number:
		s, err := formatCanonicalJSONNumber(val)
		if err != nil {
			return err
		}
		buf.WriteString(s)
		return nil
	case json.RawMessage:
		dec := json.NewDecoder(bytes.NewReader(val))
		dec.UseNumber()
		var decoded any
		if err := dec.Decode(&decoded); err != nil {
			return fmt.Errorf("snapshot: canonicalJSON invalid json.RawMessage: %w", err)
		}
		var extra any
		if err := dec.Decode(&extra); err != io.EOF {
			if err == nil {
				return errors.New("snapshot: canonicalJSON json.RawMessage has trailing JSON values")
			}
			return fmt.Errorf("snapshot: canonicalJSON json.RawMessage trailing data: %w", err)
		}
		return encodeCanonicalValue(buf, decoded, ancestors, depth+1)
	case map[string]any:
		return encodeCanonicalMap(buf, val, ancestors, depth+1)
	case RowData:
		return encodeCanonicalMap(buf, map[string]any(val), ancestors, depth+1)
	case []any:
		if val == nil {
			buf.WriteString("null")
			return nil
		}
		if len(val) == 0 {
			buf.WriteString("[]")
			return nil
		}
		key := fmt.Sprintf("slice:%x", reflect.ValueOf(val).Pointer())
		if ancestors[key] {
			return errors.New("snapshot: canonicalJSON circular reference detected")
		}
		ancestors[key] = true
		defer delete(ancestors, key)
		buf.WriteByte('[')
		for i, item := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := encodeCanonicalValue(buf, item, ancestors, depth+1); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	}

	// Reflection fallback for typed maps with string keys, other slice/array types, and pointers.
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Pointer, reflect.Interface:
		if rv.IsNil() {
			buf.WriteString("null")
			return nil
		}
		if rv.Kind() == reflect.Pointer {
			key := fmt.Sprintf("p:%x", rv.Pointer())
			if ancestors[key] {
				return errors.New("snapshot: canonicalJSON circular reference detected")
			}
			ancestors[key] = true
			defer delete(ancestors, key)
		}
		return encodeCanonicalValue(buf, rv.Elem().Interface(), ancestors, depth+1)
	case reflect.Map:
		if rv.IsNil() {
			buf.WriteString("null")
			return nil
		}
		if rv.Type().Key().Kind() != reflect.String {
			return fmt.Errorf("snapshot: canonicalJSON unsupported map key type %s", rv.Type().Key())
		}
		m := make(map[string]any, rv.Len())
		iter := rv.MapRange()
		for iter.Next() {
			m[iter.Key().String()] = iter.Value().Interface()
		}
		// Track by original map pointer string to detect self-referential typed maps safely without unsafe.
		key := "map:" + canonicalMapPointerKey(rv)
		if ancestors[key] {
			return errors.New("snapshot: canonicalJSON circular reference detected")
		}
		ancestors[key] = true
		defer delete(ancestors, key)
		return writeCanonicalMapEntries(buf, m, ancestors, depth)
	case reflect.Slice:
		if rv.IsNil() {
			buf.WriteString("null")
			return nil
		}
		fallthrough
	case reflect.Array:
		n := rv.Len()
		if n == 0 {
			buf.WriteString("[]")
			return nil
		}
		var key string
		if rv.Kind() == reflect.Slice {
			key = fmt.Sprintf("slice:%x", rv.Pointer())
			if ancestors[key] {
				return errors.New("snapshot: canonicalJSON circular reference detected")
			}
			ancestors[key] = true
			defer delete(ancestors, key)
		}
		buf.WriteByte('[')
		for i := 0; i < n; i++ {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := encodeCanonicalValue(buf, rv.Index(i).Interface(), ancestors, depth+1); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	default:
		return fmt.Errorf("snapshot: canonicalJSON unsupported type %T", v)
	}
}

func canonicalMapPointerKey(rv reflect.Value) string {
	// fmt's %p verb supports maps directly and avoids unsafe.Pointer / Value.Pointer restrictions.
	return fmt.Sprintf("%p", rv.Interface())
}

func encodeCanonicalMap(buf *bytes.Buffer, m map[string]any, ancestors map[string]bool, depth int) error {
	if m == nil {
		buf.WriteString("null")
		return nil
	}
	key := fmt.Sprintf("%p", m)
	// Prefix distinguishes map pointer namespace from other tracked values (all %p strings differ in prefix below).
	key = "map:" + key
	if ancestors[key] {
		return errors.New("snapshot: canonicalJSON circular reference detected")
	}
	ancestors[key] = true
	defer delete(ancestors, key)
	return writeCanonicalMapEntries(buf, m, ancestors, depth)
}

func writeCanonicalMapEntries(buf *bytes.Buffer, m map[string]any, ancestors map[string]bool, depth int) error {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	buf.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		appendCanonicalJSONString(buf, k)
		buf.WriteByte(':')
		// Note: nil values are serialized as JSON null and NEVER omitted (unlike JS undefined).
		if err := encodeCanonicalValue(buf, m[k], ancestors, depth+1); err != nil {
			return err
		}
	}
	buf.WriteByte('}')
	return nil
}

const canonicalHexDigits = "0123456789abcdef"

// appendCanonicalJSONString escapes a UTF-8 string exactly like JS JSON.stringify.
// Iterating raw bytes is safe because UTF-8 multi-byte sequences never contain ASCII < 0x80 bytes.
func appendCanonicalJSONString(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	start := 0
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b >= 0x20 && b != '"' && b != '\\' {
			continue
		}
		if start < i {
			buf.WriteString(s[start:i])
		}
		switch b {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			buf.WriteString(`\u00`)
			buf.WriteByte(canonicalHexDigits[b>>4])
			buf.WriteByte(canonicalHexDigits[b&0x0f])
		}
		start = i + 1
	}
	if start < len(s) {
		buf.WriteString(s[start:])
	}
	buf.WriteByte('"')
}

func formatCanonicalFloat(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", fmt.Errorf("snapshot: canonicalJSON non-finite number %v is not supported", f)
	}
	if f == 0 {
		return "0", nil // also normalizes -0 to "0" like JS String(-0)
	}
	abs := math.Abs(f)
	const maxSafeInt = 9007199254740991 // 2^53 - 1 (JS Number.MAX_SAFE_INTEGER)
	if math.Trunc(f) == f && abs <= maxSafeInt {
		return strconv.FormatInt(int64(f), 10), nil
	}
	// ECMAScript Number::toString uses fixed-point decimal for 1e-6 <= |f| < 1e21.
	if abs >= 1e-6 && abs < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64), nil
	}
	// Scientific notation outside that range: Go uses padded exponent like e-07; JS uses e-7 / e+21.
	s := strconv.FormatFloat(f, 'e', -1, 64)
	eIdx := strings.IndexByte(s, 'e')
	if eIdx < 0 {
		return s, nil
	}
	mant, exp := s[:eIdx], s[eIdx+1:]
	sign := ""
	if len(exp) > 0 && (exp[0] == '+' || exp[0] == '-') {
		if exp[0] == '+' {
			sign = "+"
		} else {
			sign = "-"
		}
		exp = exp[1:]
	}
	exp = strings.TrimLeft(exp, "0")
	if exp == "" {
		exp = "0"
	}
	return mant + "e" + sign + exp, nil
}

func formatCanonicalJSONNumber(n json.Number) (string, error) {
	s := string(n)
	if !strings.ContainsAny(s, ".eE") {
		if i, err := strconv.ParseInt(s, 10, 64); err == nil {
			return strconv.FormatInt(i, 10), nil
		}
		if u, err := strconv.ParseUint(s, 10, 64); err == nil {
			return strconv.FormatUint(u, 10), nil
		}
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return "", fmt.Errorf("snapshot: canonicalJSON invalid json.Number %q: %w", s, err)
	}
	return formatCanonicalFloat(f)
}

// ---------------------------------------------------------------------------
// SQLite scanning / RowData encoding and reverse bind helpers
// ---------------------------------------------------------------------------

func isRealColumnSpec(c ColumnSpec) bool {
	if c.SQLType == "" {
		return false
	}
	t := strings.ToUpper(c.SQLType)
	return strings.Contains(t, "REAL") || strings.Contains(t, "FLOAT") || strings.Contains(t, "DOUBLE")
}

// SelectColumnSpecs returns the ordered ColumnSpec list corresponding 1:1 to SelectColumnsList(spec)
// and to the positional order of ScanRow, ValuesToRowData/RowDataFromValues and BindValues.
func SelectColumnSpecs(spec TableSpec) []ColumnSpec {
	names := spec.EffectiveSelectCols()
	byName := make(map[string]ColumnSpec, len(spec.Columns))
	for _, c := range spec.Columns {
		byName[c.Name] = c
	}
	out := make([]ColumnSpec, 0, len(names))
	for _, name := range names {
		if c, ok := byName[name]; ok {
			out = append(out, c)
		} else {
			out = append(out, ColumnSpec{Name: name, Kind: KindText})
		}
	}
	return out
}

// SelectColumnsList returns the plain quoted comma-separated column list for SELECT / INSERT projections
// using spec.EffectiveSelectCols() (for `user` only the 28 whitelist columns — never SELECT *).
// Unlike TS selectProjectionListSql, no CAST(... AS TEXT) is needed because Go scans int64/bytes natively
// and converts KindID via strconv.FormatInt without float64 rounding.
func SelectColumnsList(spec TableSpec) string {
	cols := SelectColumnSpecs(spec)
	parts := make([]string, len(cols))
	for i, c := range cols {
		parts[i] = QuoteIdentifier(c.Name)
	}
	return strings.Join(parts, ", ")
}

// ScanRow scans the next row (e.g. from *sql.Rows with `SELECT <SelectColumnsList(spec)> FROM ...`)
// into a RowData using spec's column kinds. Column order must match SelectColumnSpecs(spec)
// (i.e. SelectColumnsList(spec)). SQL NULL becomes nil for every kind.
func ScanRow(spec TableSpec, scanner RowScanner) (RowData, error) {
	if scanner == nil {
		return nil, errors.New("snapshot: ScanRow nil scanner")
	}
	cols := SelectColumnSpecs(spec)
	vals := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	if err := scanner.Scan(ptrs...); err != nil {
		return nil, err
	}
	row, err := ValuesToRowData(spec, vals)
	if err != nil {
		return nil, fmt.Errorf("snapshot: scan table %q: %w", spec.Name, err)
	}
	return row, nil
}

// ValuesToRowData converts a positional slice of scanned SQLite values (int64, float64, bool, string,
// []byte, sql.RawBytes, or nil for SQL NULL) into RowData in SelectColumnSpecs(spec) order.
func ValuesToRowData(spec TableSpec, values []any) (RowData, error) {
	cols := SelectColumnSpecs(spec)
	if len(values) != len(cols) {
		return nil, fmt.Errorf("snapshot: table %q value count %d != select column count %d", spec.Name, len(values), len(cols))
	}
	row := make(RowData, len(cols))
	for i, c := range cols {
		converted, err := decodeScannedValue(c, values[i])
		if err != nil {
			return nil, fmt.Errorf("column %q (%s): %w", c.Name, c.Kind, err)
		}
		row[c.Name] = converted
	}
	return row, nil
}

// RowDataFromValues is an explicit-named alias of ValuesToRowData for callers scanning []any themselves.
func RowDataFromValues(spec TableSpec, values []any) (RowData, error) {
	return ValuesToRowData(spec, values)
}

func decodeScannedValue(c ColumnSpec, v any) (any, error) {
	if rb, ok := v.(sql.RawBytes); ok {
		if rb == nil {
			return nil, nil
		}
		v = []byte(rb)
	}
	if v == nil {
		return nil, nil
	}

	switch c.Kind {
	case KindID:
		return decodeIDString(v)
	case KindBool:
		return decodeBoolValue(v)
	case KindInt:
		if isRealColumnSpec(c) {
			return decodeFloatValue(v)
		}
		switch x := v.(type) {
		case int64:
			return x, nil
		case int:
			return int64(x), nil
		case int32:
			return int64(x), nil
		case int16:
			return int64(x), nil
		case uint64:
			if x > math.MaxInt64 {
				return nil, fmt.Errorf("int value %d overflows int64", x)
			}
			return int64(x), nil
		case float64:
			if math.IsNaN(x) || math.IsInf(x, 0) {
				return nil, fmt.Errorf("non-finite int column value %v", x)
			}
			if math.Trunc(x) == x && x >= -9223372036854775808.0 && x < 9223372036854775808.0 {
				return int64(x), nil
			}
			return x, nil
		case string:
			return parseIntOrFloatString(x)
		case []byte:
			if x == nil {
				return nil, nil
			}
			return parseIntOrFloatString(string(x))
		case json.Number:
			if i, err := x.Int64(); err == nil {
				return i, nil
			}
			f, err := x.Float64()
			if err != nil {
				return nil, err
			}
			return decodeScannedValue(c, f)
		default:
			return nil, fmt.Errorf("unsupported int source type %T", v)
		}
	case KindText, KindBlobText:
		switch x := v.(type) {
		case string:
			return x, nil
		case []byte:
			if x == nil {
				return nil, nil
			}
			// string([]byte) copies bytes into an immutable string — exact UTF-8 including NUL, emoji, etc.
			return string(x), nil
		case int64:
			return strconv.FormatInt(x, 10), nil
		case float64:
			return strconv.FormatFloat(x, 'f', -1, 64), nil
		case bool:
			return strconv.FormatBool(x), nil
		default:
			return nil, fmt.Errorf("unsupported %s source type %T", c.Kind, v)
		}
	default:
		return nil, fmt.Errorf("unknown column kind %q", c.Kind)
	}
}

func decodeIDString(v any) (string, error) {
	switch x := v.(type) {
	case string:
		i, err := strconv.ParseInt(x, 10, 64)
		if err != nil {
			return "", fmt.Errorf("invalid id string %q: %w", x, err)
		}
		return strconv.FormatInt(i, 10), nil
	case []byte:
		if x == nil {
			return "", nil
		}
		return decodeIDString(string(x))
	case int64:
		return strconv.FormatInt(x, 10), nil
	case int:
		return strconv.FormatInt(int64(x), 10), nil
	case int32:
		return strconv.FormatInt(int64(x), 10), nil
	case uint64:
		return strconv.FormatUint(x, 10), nil
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || math.Trunc(x) != x || x < -9223372036854775808.0 || x >= 9223372036854775808.0 {
			return "", fmt.Errorf("id float64 %v is not an exact int64", x)
		}
		return strconv.FormatInt(int64(x), 10), nil
	case json.Number:
		i, err := x.Int64()
		if err != nil {
			return "", err
		}
		return strconv.FormatInt(i, 10), nil
	default:
		return "", fmt.Errorf("unsupported id source type %T", v)
	}
}

func decodeBoolValue(v any) (bool, error) {
	switch x := v.(type) {
	case bool:
		return x, nil
	case int64:
		return x != 0, nil
	case int:
		return x != 0, nil
	case float64:
		return x != 0, nil
	case string:
		return parseBoolText(x)
	case []byte:
		if x == nil {
			return false, nil
		}
		return parseBoolText(string(x))
	default:
		return false, fmt.Errorf("unsupported bool source type %T", v)
	}
}

func parseBoolText(s string) (bool, error) {
	if i, err := strconv.ParseInt(s, 10, 64); err == nil {
		return i != 0, nil
	}
	b, err := strconv.ParseBool(s)
	if err != nil {
		return false, fmt.Errorf("invalid bool text %q", s)
	}
	return b, nil
}

func parseIntOrFloatString(s string) (any, error) {
	if i, err := strconv.ParseInt(s, 10, 64); err == nil {
		return i, nil
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil, fmt.Errorf("invalid numeric string %q", s)
	}
	return f, nil
}

func decodeFloatValue(v any) (float64, error) {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, fmt.Errorf("non-finite float value %v", x)
		}
		return x, nil
	case float32:
		return float64(x), nil
	case int64:
		return float64(x), nil
	case int:
		return float64(x), nil
	case string:
		f, err := strconv.ParseFloat(x, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, fmt.Errorf("invalid float string %q", x)
		}
		return f, nil
	case []byte:
		if x == nil {
			return 0, nil
		}
		return decodeFloatValue(string(x))
	case json.Number:
		return x.Float64()
	default:
		return 0, fmt.Errorf("unsupported float source type %T", v)
	}
}

// BindValue converts one RowData field value back into a SQLite driver bind parameter for col:
//   - nil -> nil (SQL NULL)
//   - KindID -> int64 (strings parsed with strconv.ParseInt(s, 10, 64) — exact 63-bit, never float64)
//   - KindInt -> int64 for integer columns; float64 for REAL columns (geo_longitude/geo_latitude)
//   - KindBool -> int64 1 or 0
//   - KindText -> string
//   - KindBlobText -> []byte (UTF-8 bytes) so SQLite stores a BLOB, not TEXT
func BindValue(col ColumnSpec, v any) (any, error) {
	if rb, ok := v.(sql.RawBytes); ok {
		if rb == nil {
			return nil, nil
		}
		v = []byte(rb)
	}
	if v == nil {
		return nil, nil
	}

	switch col.Kind {
	case KindID:
		switch x := v.(type) {
		case string:
			i, err := strconv.ParseInt(x, 10, 64)
			if err != nil {
				return nil, fmt.Errorf("bind id %q: %w", x, err)
			}
			return i, nil
		case []byte:
			if x == nil {
				return nil, nil
			}
			return BindValue(col, string(x))
		case int64:
			return x, nil
		case int:
			return int64(x), nil
		case int32:
			return int64(x), nil
		case uint64:
			if x > math.MaxInt64 {
				return nil, fmt.Errorf("bind id uint64 %d overflows int64", x)
			}
			return int64(x), nil
		case float64:
			if math.IsNaN(x) || math.IsInf(x, 0) || math.Trunc(x) != x || x < -9223372036854775808.0 || x >= 9223372036854775808.0 {
				return nil, fmt.Errorf("bind id float64 %v is not exact int64", x)
			}
			return int64(x), nil
		case json.Number:
			return x.Int64()
		default:
			return nil, fmt.Errorf("bind id unsupported type %T", v)
		}
	case KindInt:
		if isRealColumnSpec(col) {
			f, err := decodeFloatValue(v)
			if err != nil {
				return nil, err
			}
			return f, nil
		}
		switch x := v.(type) {
		case int64:
			return x, nil
		case int:
			return int64(x), nil
		case int32:
			return int64(x), nil
		case string:
			i, err := strconv.ParseInt(x, 10, 64)
			if err != nil {
				return nil, fmt.Errorf("bind int %q: %w", x, err)
			}
			return i, nil
		case []byte:
			if x == nil {
				return nil, nil
			}
			return BindValue(col, string(x))
		case float64:
			if math.IsNaN(x) || math.IsInf(x, 0) || math.Trunc(x) != x || x < -9223372036854775808.0 || x >= 9223372036854775808.0 {
				return nil, fmt.Errorf("bind integer column %q got non-integer float %v", col.Name, x)
			}
			return int64(x), nil
		case json.Number:
			return x.Int64()
		default:
			return nil, fmt.Errorf("bind int column %q unsupported type %T", col.Name, v)
		}
	case KindBool:
		b, err := decodeBoolValue(v)
		if err != nil {
			return nil, err
		}
		if b {
			return int64(1), nil
		}
		return int64(0), nil
	case KindText:
		switch x := v.(type) {
		case string:
			return x, nil
		case []byte:
			if x == nil {
				return nil, nil
			}
			return string(x), nil
		default:
			return nil, fmt.Errorf("bind text column %q unsupported type %T", col.Name, v)
		}
	case KindBlobText:
		switch x := v.(type) {
		case string:
			return []byte(x), nil // UTF-8 bytes -> SQLite BLOB
		case []byte:
			if x == nil {
				return nil, nil
			}
			out := make([]byte, len(x))
			copy(out, x)
			return out, nil
		default:
			return nil, fmt.Errorf("bind blobText column %q unsupported type %T", col.Name, v)
		}
	default:
		return nil, fmt.Errorf("bind unknown column kind %q", col.Kind)
	}
}

// BindValuesE converts row (in SelectColumnSpecs(spec) / SelectColumnsList(spec) order) into positional
// SQLite bind arguments, returning an error if any value cannot be represented.
func BindValuesE(spec TableSpec, row RowData) ([]any, error) {
	cols := SelectColumnSpecs(spec)
	out := make([]any, len(cols))
	for i, c := range cols {
		v, err := BindValue(c, row[c.Name])
		if err != nil {
			return nil, fmt.Errorf("snapshot: bind table %q column %q: %w", spec.Name, c.Name, err)
		}
		out[i] = v
	}
	return out, nil
}

// BindValues converts row into positional SQLite bind arguments matching SelectColumnsList(spec)
// (so `INSERT INTO "<tbl>" (<SelectColumnsList(spec)>) VALUES (?, ?, ...)` works directly).
// Returns nil on conversion error; use BindValuesE to receive the specific error.
func BindValues(spec TableSpec, row RowData) []any {
	out, err := BindValuesE(spec, row)
	if err != nil {
		return nil
	}
	return out
}

// RecordID extracts the primary key recordId string of row (row[spec.PKCol] decimal string).
// RowData produced by ScanRow/ValuesToRowData always stores KindID PK values as string.
func RecordID(spec TableSpec, row RowData) string {
	v, ok := row[spec.PKCol]
	if !ok || v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.FormatInt(int64(x), 10)
	case []byte:
		return string(x)
	case sql.RawBytes:
		return string(x)
	case float64:
		if math.Trunc(x) == x {
			return strconv.FormatInt(int64(x), 10)
		}
	}
	s, err := decodeIDString(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	return s
}
