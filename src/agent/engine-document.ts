import { autoExcludes, hashPiiValue } from '../pii'
import { propertyName } from '../runtime/mapper'
import { childKey, encodeKey, type KeyPathSegment } from './key-encoding'
import { normalizeValue } from './normalize'

import type { AgentSourceConfig, AgentStreamConfig } from './config'
import type { Row } from './drivers'

/*
 * A source row as a document for the engine's nested ingest. Scalars and
 * arrays of scalars become properties (snake_case, as the mapper names
 * them); a nested object, and each object of an array, becomes a child
 * record labelled with its key in UPPER_SNAKE_CASE. Every record carries an
 * `external_id`: the root's from the row id, a child's from the root's and
 * its path (key-encoding.ts), so a merge by `external_id` matches children
 * too and a re-run updates instead of duplicating. Array children are
 * identified by position.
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

/** The column holding a row's id. */
export const idColumnOf = (source: AgentSourceConfig, stream: AgentStreamConfig) =>
  source.type === 'mongodb' && stream.id === 'id' ? '_id' : stream.id

/** The child label of a nested key. */
export const childLabel = (key: string) => propertyName(key).toUpperCase()

/** The engine document of a row; undefined when the row has no id. */
export function engineDocument(
  source: AgentSourceConfig,
  stream: AgentStreamConfig,
  row: Row,
  hashKey?: string
): Record<string, unknown> | undefined {
  const idColumn = idColumnOf(source, stream)
  const rootKey = encodeKey(row[idColumn])
  if (rootKey === undefined) {
    return undefined
  }
  const rules = stream.fields ?? {}
  const relationFields = new Set((stream.relations ?? []).map((relation) => relation.field))

  const build = (object: Record<string, unknown>, path: KeyPathSegment[], sourcePath: string[], raw?: Row) => {
    const out: Record<string, unknown> = {}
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
        // A reference: the target's external_id, encoded the same way, so the link can join on it.
        out[propertyName(key)] = rule === 'hash' ? hashed(raw[key]) : (encodeKey(raw[key]) ?? null)
        continue
      }
      if (rule === 'hash') {
        const result = hashed(value)
        if (result !== undefined) {
          out[propertyName(key)] = result
        }
        continue
      }
      const objects = Array.isArray(value) && value.length > 0 && value.every(isPlainObject)
      if (isPlainObject(value) || objects) {
        const label = childLabel(key)
        const children = (isPlainObject(value) ? [value] : (value as Array<Record<string, unknown>>)).map((child, index) => {
          const childPath = isPlainObject(value) ? [...path, key] : [...path, key, index]
          return { ...build(child, childPath, [...sourcePath, key]), external_id: childKey(rootKey, childPath) }
        })
        const existing = out[label]
        out[label] = existing === undefined && isPlainObject(value) ? children[0] : [...(existing === undefined ? [] : [existing].flat()), ...children]
        continue
      }
      out[propertyName(key)] = Array.isArray(value) && !value.every((item) => item === null || typeof item !== 'object') ? JSON.stringify(value) : value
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
