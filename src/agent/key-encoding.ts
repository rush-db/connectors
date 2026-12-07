import { createHmac } from 'node:crypto'

/*
 * The key encoding contract: how a source row's id becomes `external_id` in
 * RushDB. Readers that join back to the source (a MongoDB `_id` to its
 * record) depend on it, so it is pinned by golden vectors in
 * `test/vectors/key-encoding.json`, which other repositories copy and test
 * against.
 *
 * - ObjectId → 24-char lowercase hex
 * - string → itself
 * - int32 / int64 → decimal string (a double holding an integer reads the
 *   same in JavaScript, and MongoDB holds them equal as `_id`s)
 * - UUID (BSON binary subtype 4) → canonical hyphenated lowercase form
 * - a document (compound `_id`) → its fields in order as compact JSON, each
 *   value typed like Extended JSON: `{"$oid": …}`, `{"$uuid": …}`,
 *   `{"$numberLong": …}` for every integer width, strings and documents as
 *   they are
 *
 * Any other type (doubles with a fraction, dates, booleans, Decimal128,
 * other binary, arrays) is outside the contract and refused.
 *
 * A hashed id is the keyed SHA-256 (hex) of the encoded id, exactly as it
 * is: unlike hashed personal fields, nothing is trimmed or lowercased, so
 * ids that differ only in case stay two records.
 *
 * Nested child records have no id of their own: theirs is derived from the
 * root's label, the root's id and the path of keys and array positions that
 * leads to them. Every part is percent-encoded as UTF-8 (only A-Z, a-z,
 * 0-9, `-` and `_` stay), positions are written `#<index>`, and the parts are
 * joined with `/`, so a key holding `.`, `/` or `[` never collides with a
 * nesting of shorter keys, and two labels with the same root ids never share
 * a child.
 */

/** A path step below the root: an object key, or an array position. */
export type KeyPathSegment = string | number

/** A source id of a type the key encoding does not cover. */
export class KeyEncodingError extends Error {
  constructor(readonly type: string) {
    super(`a ${type} value, which is outside the key encoding (ObjectId, string, int32/int64, UUID, or a document of these)`)
    this.name = 'KeyEncodingError'
  }
}

const ctorName = (value: unknown) => (value !== null && typeof value === 'object' ? (value as object).constructor?.name : undefined)

const isDocument = (value: unknown) => ctorName(value) === 'Object'

const hyphenated = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`

/** The type name an error reports. */
function typeName(value: unknown): string {
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return 'array'
  }
  if (value instanceof Date) {
    return 'date'
  }
  if (typeof value === 'number' || ctorName(value) === 'Double') {
    return 'double'
  }
  return ctorName(value) ?? typeof value
}

/** A UUID's hyphenated form, or undefined. */
function uuidOf(value: unknown): string | undefined {
  const ctor = ctorName(value)
  if (ctor === 'UUID') {
    return String(value).toLowerCase()
  }
  if (ctor === 'Binary' && (value as any).sub_type === 4) {
    // A UUID the driver did not promote.
    return hyphenated(String((value as any).toString('hex')).toLowerCase())
  }
  return undefined
}

/** An integer's decimal form, or undefined. */
function integerOf(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? String(value === 0 ? 0 : value) : undefined
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  const ctor = ctorName(value)
  if (ctor === 'Long') {
    return String(value)
  }
  if (ctor === 'Int32' || ctor === 'Double') {
    // Wrappers of a driver that does not promote values.
    return integerOf((value as any).value)
  }
  return undefined
}

/** A value inside a compound id, typed. */
function typedValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
  }
  if (ctorName(value) === 'ObjectId') {
    return { $oid: (value as any).toHexString().toLowerCase() }
  }
  const uuid = uuidOf(value)
  if (uuid !== undefined) {
    return { $uuid: uuid }
  }
  const integer = integerOf(value)
  if (integer !== undefined) {
    return { $numberLong: integer }
  }
  if (isDocument(value)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, typedValue(item)]))
  }
  throw new KeyEncodingError(typeName(value))
}

/**
 * `external_id` of a root record from its source id; undefined for a missing
 * id; a `KeyEncodingError` for a type outside the contract.
 */
export function encodeKey(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') {
    return undefined
  }
  if (typeof value === 'string') {
    return value
  }
  if (ctorName(value) === 'ObjectId') {
    return (value as any).toHexString().toLowerCase()
  }
  if (isDocument(value)) {
    return JSON.stringify(typedValue(value))
  }
  const key = uuidOf(value) ?? integerOf(value)
  if (key === undefined) {
    throw new KeyEncodingError(typeName(value))
  }
  return key
}

const encodePart = (part: string) => encodeURIComponent(part).replace(/[!'()*.~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

/** `external_id` of a nested child record: the root's label and id, and the path to the child. */
export function childKey(rootLabel: string, rootKey: string, path: KeyPathSegment[]): string {
  return [encodePart(rootLabel), encodePart(rootKey), ...path.map((segment) => (typeof segment === 'number' ? `#${segment}` : encodePart(segment)))].join('/')
}

/**
 * The start every child id of a root shares: its label and id, then `/`.
 * Percent-encoding keeps `/` out of both parts, so the children of `abc`
 * never share it with those of `abc/x` or `abcd`.
 */
export function childPrefix(rootLabel: string, rootKey: string): string {
  return `${childKey(rootLabel, rootKey, [])}/`
}

/** A hashed id: the keyed SHA-256 (hex) of the encoded id, exactly as it is. */
export function hashKey(key: string, secret: string): string {
  return createHmac('sha256', secret).update(key).digest('hex')
}
