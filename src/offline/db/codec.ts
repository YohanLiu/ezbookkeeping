/**
 * Pure row codec and SQL statement builders for the 10 local mirror tables (A03, §2.2 / §2.3).
 *
 * This module NEVER holds a database connection. All SQL strings double-quote table and column
 * identifiers (so reserved table names such as `"transaction"` are always safe).
 *
 * Call conventions (pick either the SQL + params pair or the `*Query` `{ sql, params }` helpers):
 * - Upsert full row:
 *     `await tx.run(upsertRowSql(table), encodeRowDataToParams(table, rowData))`
 *     or `const { sql, params } = upsertRowQuery(table, rowData); await tx.run(sql, params);`
 * - Select all rows (auto `CAST` on `id` columns):
 *     `const rawRows = await tx.query(selectAllRowsSql(table));`
 *     `const rows = rawRows.map(r => decodeRawRowToRowData(table, r));`
 * - Select one row by primary key:
 *     `await tx.query(selectRowByIdSql(table), [pkDecimalString])`
 *     or `const q = selectRowByPkQuery(table, pkDecimalString); await tx.query(q.sql, q.params);`
 * - Delete one row by primary key:
 *     `await tx.run(deleteRowByPkSql(table), [pkDecimalString])`
 *     or `const q = deleteRowByPkQuery(table, pkDecimalString); await tx.run(q.sql, q.params);`
 * - Ack / raw embedded rows:
 *     `rowDataFromAckRow(table, ackRow)` validates & normalizes a complete ack `RowData`
 *     (returns canonical JSON `RowData`, NOT bind params — pass it to `encodeRowDataToParams`
 *     or `upsertRowQuery` when writing to SQLite).
 */

import type { ColumnSpec, TableSpec } from './columns.ts';
import { getTableSpec } from './columns.ts';
import type { SqlValue } from './driver.ts';
import type { RowData } from '../protocol/types.ts';

export type { RowData } from '../protocol/types.ts';

/** A runnable SQL statement plus its ordered positional bind parameters. */
export interface SqlStatement {
    sql: string;
    params: SqlValue[];
}

/** Result of encoding only a subset of columns of a row. */
export interface PartialRowParams {
    columns: string[];
    params: SqlValue[];
}

const ID_DECIMAL_RE = /^-?\d+$/;
const SAFE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

/** Quotes a validated SQL identifier with double quotes (rejects anything unsafe). */
export function quoteIdentifier(identifier: string): string {
    if (!SAFE_IDENTIFIER_RE.test(identifier)) {
        throw new Error(`Unsafe SQL identifier: ${identifier}`);
    }
    return `"${identifier}"`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertRowDataObject(table: string, value: unknown, label: string): void {
    if (!isRecord(value)) {
        throw new Error(`${label} for table "${table}" must be a non-null plain object (RowData)`);
    }
}

const COLUMN_MAP_CACHE = new Map<string, Map<string, ColumnSpec>>();

function getColumnMap(spec: TableSpec): Map<string, ColumnSpec> {
    // TableSpec metadata is immutable and shared per table name; cache one lookup map per table.
    let map = COLUMN_MAP_CACHE.get(spec.name);
    if (!map) {
        map = new Map<string, ColumnSpec>();
        for (const col of spec.columns) {
            map.set(col.name, col);
        }
        COLUMN_MAP_CACHE.set(spec.name, map);
    }
    return map;
}

function getRequiredColumn(table: string, spec: TableSpec, colName: string, map: Map<string, ColumnSpec>): ColumnSpec {
    const col = map.get(colName);
    if (!col) {
        throw new Error(`Unknown column "${colName}" for mirror table "${table}"`);
    }
    return col;
}

function hasDefinedOwnValue(obj: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

/** Encodes a `kind === 'id'` value to a decimal string (or `null` for NULL). Never uses `Number` on strings. */
function encodeIdValue(table: string, colName: string, value: unknown): string | null {
    if (value === null) {
        return null;
    }
    if (typeof value === 'string') {
        if (!ID_DECIMAL_RE.test(value)) {
            throw new Error(
                `Invalid id value for ${table}.${colName}: expected decimal string matching ${ID_DECIMAL_RE}, got ${JSON.stringify(value)}`
            );
        }
        // Keep the exact decimal string untouched (negative temporary IDs are legal).
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value)) {
            throw new Error(
                `Invalid id value for ${table}.${colName}: numeric id ${String(value)} is not a safe integer; pass a decimal string`
            );
        }
        return String(value);
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    throw new Error(`Invalid id value type for ${table}.${colName}: expected string, got ${typeof value}`);
}

function toBooleanValue(table: string, colName: string, value: unknown): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
        return Number(value) !== 0;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim().toLowerCase();
        if (trimmed === 'false') {
            return false;
        }
        if (trimmed === 'true') {
            return true;
        }
        const n = Number(trimmed);
        if (!Number.isNaN(n) && trimmed !== '') {
            return n !== 0;
        }
    }
    throw new Error(`Invalid bool value for ${table}.${colName}: ${String(value)}`);
}

function encodeBoolBindValue(table: string, colName: string, value: unknown): number | null {
    if (value === null) {
        return null;
    }
    return toBooleanValue(table, colName, value) ? 1 : 0;
}

function encodeIntNumber(table: string, colName: string, colSpec: ColumnSpec, value: unknown): number {
    let n: number;
    if (typeof value === 'number') {
        n = value;
    } else if (typeof value === 'string') {
        if (value.trim() === '') {
            throw new Error(`Invalid int value for ${table}.${colName}: empty string`);
        }
        n = Number(value);
    } else if (typeof value === 'bigint') {
        if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
            throw new Error(`Invalid int value for ${table}.${colName}: bigint ${value.toString()} is outside safe integer range`);
        }
        n = Number(value);
    } else {
        throw new Error(`Invalid int value type for ${table}.${colName}: ${typeof value}`);
    }

    const isReal = colSpec.sqlType?.toUpperCase() === 'REAL';
    if (isReal) {
        if (!Number.isFinite(n)) {
            throw new Error(`Invalid REAL value for ${table}.${colName}: ${String(value)}`);
        }
    } else if (!Number.isSafeInteger(n)) {
        throw new Error(`Invalid int value for ${table}.${colName}: expected safe integer, got ${String(value)}`);
    }
    return n;
}

function encodeTextValue(table: string, colName: string, value: unknown): string | null {
    if (value === null) {
        return null;
    }
    if (typeof value !== 'string') {
        throw new Error(`Invalid text value for ${table}.${colName}: expected string or null, got ${typeof value}`);
    }
    return value;
}

function encodeBlobTextValue(table: string, colName: string, value: unknown): Uint8Array | null {
    if (value === null) {
        return null;
    }
    if (typeof value === 'string') {
        return UTF8_ENCODER.encode(value);
    }
    if (value instanceof Uint8Array) {
        // Copy into a plain Uint8Array view so byteOffset/byteLength and realm differences never leak.
        return new Uint8Array(value);
    }
    throw new Error(`Invalid blobText value for ${table}.${colName}: expected string or Uint8Array, got ${typeof value}`);
}

function encodeColumnBindValue(table: string, colSpec: ColumnSpec, value: unknown): SqlValue {
    switch (colSpec.kind) {
        case 'id':
            return encodeIdValue(table, colSpec.name, value);
        case 'bool':
            return encodeBoolBindValue(table, colSpec.name, value);
        case 'int':
            return value === null ? null : encodeIntNumber(table, colSpec.name, colSpec, value);
        case 'text':
            return encodeTextValue(table, colSpec.name, value);
        case 'blobText':
            return encodeBlobTextValue(table, colSpec.name, value);
    }
}

/**
 * Encodes a full `RowData` into positional SQLite bind params in `spec.columns` order
 * (or in `orderedCols` order when explicitly supplied).
 *
 * Every selected column must be present as an own property with a non-`undefined` value;
 * explicit `null` is preserved as SQL `NULL`. Throws a descriptive error on missing keys,
 * unknown columns, malformed `id` strings, or unsafe `int` values.
 */
export function encodeRowDataToParams(
    table: string,
    rowData: RowData,
    orderedCols?: readonly string[]
): SqlValue[] {
    const spec = getTableSpec(table);
    assertRowDataObject(table, rowData, 'rowData');
    const map = getColumnMap(spec);
    const names = orderedCols ? Array.from(orderedCols) : spec.columns.map(c => c.name);

    const params: SqlValue[] = [];
    for (const name of names) {
        const colSpec = getRequiredColumn(table, spec, name, map);
        if (!hasDefinedOwnValue(rowData, name)) {
            throw new Error(
                `Missing column "${name}" in rowData for table "${table}" ` +
                `(encodeRowDataToParams is a full-row codec; use encodePartialRowDataToParams for partial rows)`
            );
        }
        params.push(encodeColumnBindValue(table, colSpec, rowData[name]));
    }
    return params;
}

/** Alias of `encodeRowDataToParams` (returns `SqlValue[]`, NOT `{ sql, params }`). */
export const encodeRowParams = encodeRowDataToParams;

/**
 * §2.3 line-192 alias of `encodeRowDataToParams`: despite the historical name, this ENCODES
 * a `RowData` object into bind params for `driver.run` / `tx.run` (`SqlValue[]`).
 */
export function decodeRowForBind(table: string, rowData: RowData): SqlValue[] {
    return encodeRowDataToParams(table, rowData);
}

/**
 * Encodes only the provided (non-`undefined`) mirror columns of `rowData`, returning the
 * ordered `columns` list and matching `params` (in `spec.columns` order). Unknown non-undefined
 * keys throw so column-name typos are never silently dropped.
 */
export function encodePartialRowDataToParams(table: string, rowData: RowData): PartialRowParams {
    const spec = getTableSpec(table);
    assertRowDataObject(table, rowData, 'rowData');
    const map = getColumnMap(spec);

    for (const key of Object.keys(rowData)) {
        if (rowData[key] !== undefined && !map.has(key)) {
            throw new Error(`Unknown column "${key}" in partial rowData for mirror table "${table}"`);
        }
    }

    const columns: string[] = [];
    const params: SqlValue[] = [];
    for (const colSpec of spec.columns) {
        if (!hasDefinedOwnValue(rowData, colSpec.name)) {
            continue;
        }
        columns.push(colSpec.name);
        params.push(encodeColumnBindValue(table, colSpec, rowData[colSpec.name]));
    }
    return { columns, params };
}

function decodeIdRawValue(table: string, colName: string, rawVal: unknown): string {
    if (typeof rawVal === 'number') {
        if (!Number.isSafeInteger(rawVal)) {
            throw new Error(
                `Unsafe numeric id read for ${table}.${colName}: ${String(rawVal)} is not a safe integer; ` +
                `missing CAST("${colName}" AS TEXT) in SELECT (use selectAllRowsSql / selectRowByIdSql)`
            );
        }
        return String(rawVal);
    }
    if (typeof rawVal === 'string') {
        return rawVal;
    }
    if (typeof rawVal === 'bigint') {
        return rawVal.toString();
    }
    throw new Error(`Unexpected id raw value type for ${table}.${colName}: ${typeof rawVal}`);
}

function decodeBlobTextValue(table: string, colName: string, rawVal: unknown): string {
    if (typeof rawVal === 'string') {
        return rawVal;
    }
    if (rawVal instanceof Uint8Array) {
        return UTF8_DECODER.decode(rawVal);
    }
    if (ArrayBuffer.isView(rawVal)) {
        return UTF8_DECODER.decode(new Uint8Array(rawVal.buffer, rawVal.byteOffset, rawVal.byteLength));
    }
    throw new Error(`Unexpected blobText raw value type for ${table}.${colName}: ${typeof rawVal}`);
}

/**
 * Decodes a raw SQLite row into `RowData` for every mirror column present as an own key of `rawRow`
 * (unknown keys and absent columns are omitted; explicit `null`/`undefined` values become `null`).
 *
 * - `id`: string -> string; number -> `String(n)` (throws a `CAST` hint error if not a safe integer);
 *   bigint -> decimal string.
 * - `bool`: `0`/`1`/booleans -> `false`/`true`.
 * - `int`: numeric values/bigints -> JS number (`REAL` columns stay fractional numbers).
 * - `blobText`: `Uint8Array`/`Buffer` -> UTF-8 string via non-fatal `TextDecoder`; string passes through.
 * - `text`: string (or scalar stringified); `null` stays `null`.
 */
export function decodeRawRowToRowData(table: string, rawRow: Record<string, unknown>): RowData {
    const spec = getTableSpec(table);
    if (!isRecord(rawRow)) {
        throw new Error(`rawRow for table "${table}" must be a non-null object`);
    }

    const out: RowData = {};
    for (const colSpec of spec.columns) {
        if (!Object.prototype.hasOwnProperty.call(rawRow, colSpec.name)) {
            continue;
        }
        const rawVal = rawRow[colSpec.name];
        if (rawVal === null || rawVal === undefined) {
            out[colSpec.name] = null;
            continue;
        }

        switch (colSpec.kind) {
            case 'id':
                out[colSpec.name] = decodeIdRawValue(table, colSpec.name, rawVal);
                break;
            case 'bool':
                out[colSpec.name] = toBooleanValue(table, colSpec.name, rawVal);
                break;
            case 'int': {
                if (typeof rawVal !== 'number' && typeof rawVal !== 'bigint' && typeof rawVal !== 'string') {
                    throw new Error(`Unexpected int raw value type for ${table}.${colSpec.name}: ${typeof rawVal}`);
                }
                const n = typeof rawVal === 'bigint' ? Number(rawVal) : Number(rawVal);
                if (!Number.isFinite(n)) {
                    throw new Error(`Non-finite int raw value for ${table}.${colSpec.name}: ${String(rawVal)}`);
                }
                out[colSpec.name] = n;
                break;
            }
            case 'blobText':
                out[colSpec.name] = decodeBlobTextValue(table, colSpec.name, rawVal);
                break;
            case 'text':
                if (typeof rawVal === 'string') {
                    out[colSpec.name] = rawVal;
                } else if (typeof rawVal === 'number' || typeof rawVal === 'bigint' || typeof rawVal === 'boolean') {
                    out[colSpec.name] = String(rawVal);
                } else {
                    throw new Error(`Unexpected text raw value type for ${table}.${colSpec.name}: ${typeof rawVal}`);
                }
                break;
        }
    }
    return out;
}

/** Alias of `decodeRawRowToRowData` (§2.3 line-192 name). */
export const rowDataFromRawRow = decodeRawRowToRowData;

/**
 * Validates and normalizes a complete ack `RowData` for `table`, projecting onto the table's
 * `spec.columns` whitelist (extra keys are dropped, which also protects `user` from unexpected keys).
 *
 * Returns canonical JSON `RowData` (`id` -> decimal string, `bool` -> boolean, `int` -> number,
 * `text`/`blobText` -> string, nullable `null` preserved) — NOT SQLite bind params.
 * Throws if the value is not an object, any `spec.columns` key is missing/undefined, the PK is null,
 * or any value fails its column-kind validation.
 */
export function rowDataFromAckRow(table: string, rowData: RowData): RowData {
    const spec = getTableSpec(table);
    assertRowDataObject(table, rowData, 'ack rowData');

    const out: RowData = {};
    for (const colSpec of spec.columns) {
        const name = colSpec.name;
        if (!hasDefinedOwnValue(rowData, name)) {
            throw new Error(`Missing column "${name}" in ack rowData for table "${table}"`);
        }
        const value = rowData[name];
        if (value === null) {
            if (colSpec.pk) {
                throw new Error(`Primary key column "${table}.${name}" cannot be null in ack rowData`);
            }
            out[name] = null;
            continue;
        }

        switch (colSpec.kind) {
            case 'id':
                out[name] = encodeIdValue(table, name, value);
                break;
            case 'bool':
                out[name] = toBooleanValue(table, name, value);
                break;
            case 'int':
                out[name] = encodeIntNumber(table, name, colSpec, value);
                break;
            case 'text':
                out[name] = encodeTextValue(table, name, value);
                break;
            case 'blobText': {
                const bytes = encodeBlobTextValue(table, name, value);
                out[name] = bytes === null ? null : UTF8_DECODER.decode(bytes);
                break;
            }
        }
    }
    return out;
}

function selectProjectionWithCasts(spec: TableSpec): string {
    return spec.columns.map(c => {
        const qCol = quoteIdentifier(c.name);
        return c.kind === 'id' ? `CAST(${qCol} AS TEXT) AS ${qCol}` : qCol;
    }).join(', ');
}

/**
 * Returns a runnable SQL string (`SELECT ... FROM "table"`) with `CAST("col" AS TEXT) AS "col"`
 * on every `id` column. Use directly as `driver.query(selectAllRowsSql(table))`.
 */
export function selectAllRowsSql(table: string): string {
    const spec = getTableSpec(table);
    return `SELECT ${selectProjectionWithCasts(spec)} FROM ${quoteIdentifier(spec.name)}`;
}

/**
 * Returns a runnable SQL string with a single `?` placeholder on the primary key:
 * `SELECT <projection> FROM "table" WHERE "pkCol" = ?`.
 *
 * The optional `id` argument is accepted for signature compatibility ONLY and is NEVER
 * interpolated into SQL. Bind the PK value via `driver.query(selectRowByIdSql(table), [id])`,
 * or use `selectRowByPkQuery(table, id)` to get `{ sql, params }` together.
 */
export function selectRowByIdSql(table: string, id?: string): string {
    void id;
    const spec = getTableSpec(table);
    return `${selectAllRowsSql(table)} WHERE ${quoteIdentifier(spec.pkCol)} = ?`;
}

/**
 * Returns a runnable full-row UPSERT SQL string for `table` using all `spec.columns`
 * (`INSERT INTO "table" (...) VALUES (?, ...) ON CONFLICT ("pkCol") DO UPDATE SET ...`).
 *
 * Bind params MUST be produced in the same order via `encodeRowDataToParams(table, rowData)`:
 * `await driver.run(upsertRowSql(table), encodeRowDataToParams(table, rowData))`.
 *
 * The optional `rowData` argument is ignored (never interpolated into SQL); use `upsertRowQuery`
 * to obtain `{ sql, params }` in one call.
 */
export function upsertRowSql(table: string, rowData?: RowData): string {
    void rowData;
    const spec = getTableSpec(table);
    const qTable = quoteIdentifier(spec.name);
    const colList = spec.columns.map(c => quoteIdentifier(c.name)).join(', ');
    const placeholders = spec.columns.map(() => '?').join(', ');
    const pk = quoteIdentifier(spec.pkCol);
    const nonPkCols = spec.columns.filter(c => !c.pk && c.name !== spec.pkCol);

    if (nonPkCols.length === 0) {
        return `INSERT INTO ${qTable} (${colList}) VALUES (${placeholders}) ON CONFLICT (${pk}) DO NOTHING`;
    }

    const assignments = nonPkCols
        .map(c => `${quoteIdentifier(c.name)} = excluded.${quoteIdentifier(c.name)}`)
        .join(', ');
    return `INSERT INTO ${qTable} (${colList}) VALUES (${placeholders}) ON CONFLICT (${pk}) DO UPDATE SET ${assignments}`;
}

/**
 * Returns a runnable `DELETE FROM "table" WHERE "pkCol" = ?` SQL string.
 * Bind the PK value separately (`driver.run(deleteRowByPkSql(table), [pkValue])`),
 * or use `deleteRowByPkQuery(table, pkValue)` for `{ sql, params }`.
 * Optional `pkValue` argument is accepted for compatibility and ignored.
 */
export function deleteRowByPkSql(table: string, pkValue?: string): string {
    void pkValue;
    const spec = getTableSpec(table);
    return `DELETE FROM ${quoteIdentifier(spec.name)} WHERE ${quoteIdentifier(spec.pkCol)} = ?`;
}

function encodePkBindParam(table: string, pkValue: string | number): SqlValue {
    const spec = getTableSpec(table);
    const encoded = encodeIdValue(table, spec.pkCol, pkValue);
    if (encoded === null) {
        throw new Error(`Primary key value for ${table} cannot be null`);
    }
    return encoded;
}

/** Returns `{ sql, params }` for `upsertRowSql(table)` + `encodeRowDataToParams(table, rowData)`. */
export function upsertRowQuery(table: string, rowData: RowData): SqlStatement {
    return {
        sql: upsertRowSql(table),
        params: encodeRowDataToParams(table, rowData)
    };
}

/** Returns `{ sql, params }` for selecting one row by PK (PK bound as decimal string). */
export function selectRowByPkQuery(table: string, id: string | number): SqlStatement {
    return {
        sql: selectRowByIdSql(table),
        params: [encodePkBindParam(table, id)]
    };
}

/** Alias of `selectRowByPkQuery` matching `selectRowByIdSql` naming. */
export const selectRowByIdQuery = selectRowByPkQuery;

/** Returns `{ sql, params }` for deleting one row by PK (PK bound as decimal string). */
export function deleteRowByPkQuery(table: string, pkValue: string | number): SqlStatement {
    return {
        sql: deleteRowByPkSql(table),
        params: [encodePkBindParam(table, pkValue)]
    };
}
