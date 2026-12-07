import { normalizeValue } from './normalize'

/*
 * The key encoding contract: how a source row's id becomes `external_id` in
 * RushDB. Readers that join back to the source (a MongoDB `_id` to its
 * record) depend on it, so it is pinned by golden vectors in
 * `test/vectors/key-encoding.json`, which other repositories copy and test
 * against.
 *
 * - ObjectId → 24-char lowercase hex
 * - string → itself
 * - int32 / int64 (and safe JS integers) → decimal string
 * - UUID (BSON binary subtype 4) → canonical hyphenated lowercase form
 *
 * Nested child records have no id of their own: theirs is derived from the
 * root's and the path of keys and array positions that leads to them. Every
 * part is percent-encoded as UTF-8 (only A-Z, a-z, 0-9, `-` and `_` stay),
 * positions are written `#<index>`, and the parts are joined with `/`, so a
 * key holding `.`, `/` or `[` never collides with a nesting of shorter keys.
 */

/** A path step below the root: an object key, or an array position. */
export type KeyPathSegment = string | number

/** `external_id` of a root record from its source id; undefined for a missing id. */
export function encodeKey(value: unknown): string | undefined {
  if (typeof value === 'string') {
    // As is: normalizeValue would rewrite a string that looks like a datetime.
    return value === '' ? undefined : value
  }
  if ((value as any)?.constructor?.name === 'Binary' && (value as any).sub_type === 4) {
    // A UUID the driver did not promote.
    const hex = String((value as any).toString('hex')).toLowerCase()
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  const normalized = normalizeValue(value)
  if (normalized === null || normalized === '') {
    return undefined
  }
  if (typeof normalized === 'object') {
    // `{ id: … }` references, as the mapper reads them.
    const candidate = (normalized as any).id ?? (normalized as any).value
    return candidate === undefined ? undefined : encodeKey(candidate)
  }
  return String(normalized)
}

const encodePart = (part: string) => encodeURIComponent(part).replace(/[!'()*.~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

/** `external_id` of a nested child record: the root's id and the path to the child. */
export function childKey(rootKey: string, path: KeyPathSegment[]): string {
  return [encodePart(rootKey), ...path.map((segment) => (typeof segment === 'number' ? `#${segment}` : encodePart(segment)))].join('/')
}
