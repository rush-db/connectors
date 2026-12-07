import { autoExcludes, hashPiiValue } from '../pii'
import { propertyName, type NamingOptions } from '../runtime/mapper'
import { idColumnOf, streamId } from './config'
import { childKey, encodeKey, hashKey as hashExactKey, KeyEncodingError, type KeyPathSegment } from './key-encoding'
import { normalizeValue } from './normalize'

import type { AgentSourceConfig, AgentStreamConfig } from './config'

export { idColumnOf }
import type { Row } from './drivers'

/*
 * A source row as a document for the engine's nested ingest. Scalars and
 * arrays of scalars become properties (snake_case, as the mapper names
 * them); a nested object, and each object of an array, becomes a child
 * record labelled with its key in UPPER_SNAKE_CASE. Every record carries an
 * `external_id`: the root's from the row id, a child's from the root's
 * label and id and its path (key-encoding.ts), so a merge by `external_id`
 * matches children too and a re-run updates instead of duplicating. Array
 * children are identified by position. The id follows its own rule: `hash`
 * makes `external_id` the keyed hash of the encoded id, taken exactly (the
 * config refuses `drop` on it); references are hashed the same way.
 *
 * The stream's `fields` doctrine applies by source path (`kyc.ssn`): `drop`
 * removes the value (a whole subtree for an object), `hash` keeps a keyed
 * hash of it, `keep` lets it through. A field without a rule passes unless
 * its name looks like personal data, as in `auto` mode; for an object that
 * drops the whole subtree.
 */

export type FieldRule = 'keep' | 'hash' | 'drop'

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** The child label of a nested key. */
export const childLabel = (key: string) => propertyName(key).toUpperCase()

/**
 * The engine document of a row; undefined when the row has no id. Keys are
 * named by `stream.renames` where it names their source path; `naming` hears
 * of two paths that become one property of a record, and of keys with no
 * ASCII letter or digit.
 */
export function engineDocument(
  source: AgentSourceConfig,
  stream: AgentStreamConfig,
  row: Row,
  hashKey?: string,
  naming?: Pick<NamingOptions, 'onCollision' | 'onUnnamed'>
): Record<string, unknown> | undefined {
  const idColumn = idColumnOf(source, stream)
  const rules = stream.fields ?? {}
  const keyOf = (value: unknown, role: string, field: string): string | undefined => {
    try {
      return encodeKey(value)
    } catch (error) {
      if (error instanceof KeyEncodingError) {
        throw new Error(`${streamId(source, stream)}: the ${role} ${field} holds ${error.message}`)
      }
      throw error
    }
  }
  /** An id as it is sent: encoded, and hashed when its rule says so (never in the clear without a key). */
  const sentKey = (value: unknown, role: string, field: string): string | null | undefined => {
    const key = keyOf(value, role, field)
    if (key === undefined || rules[field] !== 'hash') {
      return key
    }
    if (!hashKey) {
      throw new Error(`${streamId(source, stream)}: the ${role} ${field} is to be hashed, but there is no hashKey`)
    }
    // Exactly: ids that differ only in case are different records.
    return hashExactKey(key, hashKey)
  }
  const rootKey = sentKey(row[idColumn], 'id', idColumn)
  if (rootKey === undefined || rootKey === null) {
    return undefined
  }
  const relationFields = new Set((stream.relations ?? []).map((relation) => relation.field))

  const renames = stream.renames ?? {}
  const build = (object: Record<string, unknown>, path: KeyPathSegment[], sourcePath: string[], raw?: Row) => {
    const out: Record<string, unknown> = {}
    // Which source path each property of this record came from.
    const seen = new Map<string, string>()
    const nameOf = (key: string, fieldPath: string) => {
      const renamed = renames[fieldPath]
      if (renamed !== undefined) {
        return renamed
      }
      if (!/[A-Za-z0-9]/.test(key)) {
        naming?.onUnnamed?.(fieldPath)
      }
      return propertyName(key)
    }
    const set = (key: string, fieldPath: string, value: unknown) => {
      const name = nameOf(key, fieldPath)
      const first = seen.get(name)
      if (first !== undefined && first !== fieldPath) {
        naming?.onCollision?.(name, first, fieldPath)
        if (raw && relationFields.has(first)) {
          // A reference keeps its property: the link joins on it.
          return
        }
      }
      seen.set(name, fieldPath)
      out[name] = value
    }
    for (const [key, value] of Object.entries(object)) {
      const fieldPath = [...sourcePath, key].join('.')
      const rule = rules[fieldPath]
      if (rule === 'drop' || (rule === undefined && autoExcludes(key))) {
        continue
      }
      if (raw && key === idColumn) {
        // The row id is the record's external_id, not a property.
        continue
      }
      if (raw && relationFields.has(key)) {
        // A reference: the target's external_id, encoded (and hashed) the same way, so the link can join on it.
        // Several references in an array: a multi-value property, which a link matches on any of its values.
        const reference = raw[key]
        set(
          key,
          fieldPath,
          Array.isArray(reference) ?
            reference.map((item) => sentKey(item, 'relation field', key)).filter((item) => item !== undefined && item !== null)
          : (sentKey(reference, 'relation field', key) ?? null)
        )
        continue
      }
      if (rule === 'hash') {
        const result = hashed(value)
        if (result !== undefined) {
          set(key, fieldPath, result)
        }
        continue
      }
      const objects = Array.isArray(value) && value.length > 0 && value.every(isPlainObject)
      if (isPlainObject(value) || objects) {
        const label = nameOf(key, fieldPath).toUpperCase()
        const children = (isPlainObject(value) ? [value] : (value as Array<Record<string, unknown>>)).map((child, index) => {
          const childPath = isPlainObject(value) ? [...path, key] : [...path, key, index]
          return { ...build(child, childPath, [...sourcePath, key]), external_id: childKey(stream.label, rootKey, childPath) }
        })
        const existing = out[label]
        out[label] = existing === undefined && isPlainObject(value) ? children[0] : [...(existing === undefined ? [] : [existing].flat()), ...children]
        continue
      }
      set(key, fieldPath, Array.isArray(value) && !value.every((item) => item === null || typeof item !== 'object') ? JSON.stringify(value) : value)
    }
    return out
  }

  const hashed = (value: unknown) => {
    if (!hashKey) {
      // Never sent in the clear.
      return undefined
    }
    const normalized = normalizeValue(value)
    return Array.isArray(normalized) ? normalized.map((item) => hashPiiValue(item, hashKey)) : hashPiiValue(normalized, hashKey)
  }

  const document = build(normalizeValue(row) as Record<string, unknown>, [], [], row)
  return { ...document, external_id: rootKey }
}
