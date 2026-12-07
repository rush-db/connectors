import { childPrefix } from './key-encoding'

import { NESTED_RELATION, type EngineClient } from './engine-client'

/*
 * Nested children the source no longer holds. A re-sync merges every child
 * it sends by `external_id`, but a child it stops sending (an array that
 * shrank, a nested object that went away) would stay, still linked to its
 * root. After a page of roots is ingested in full, the children of exactly
 * those roots are looked up by the prefix their ids share (key-encoding.ts)
 * and the ones not in the page are deleted, with their relationships.
 *
 * Only labels the stream's documents produce are looked at: the labels its
 * nested ingest joined below the root label (the schema's parent → child
 * shapes), and those in the page. A record of another label stays whatever
 * its id. `$startsWith` ignores case, so the lookup is a superset: each
 * candidate is checked against the exact prefix here, and deleted by its
 * exact id.
 */

/** Roots whose prefixes go into one lookup, and ids into one delete. */
const PREFIXES_PER_QUERY = 100
const IDS_PER_DELETE = 500
const PAGE = 1000

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Every child `external_id` in an engine document, at any depth. */
export function childIdsOf(document: Record<string, unknown>, into = new Set<string>()): Set<string> {
  for (const value of Object.values(document)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isPlainObject(child)) {
        if (typeof child.external_id === 'string') {
          into.add(child.external_id)
        }
        childIdsOf(child, into)
      }
    }
  }
  return into
}

/** The labels nested ingest has put below `label`, at any depth, from the schema's parent → child shapes. */
export async function childLabelsBelow(engine: EngineClient, label: string): Promise<Set<string>> {
  const { schema } = await engine.schema()
  const edges = (schema.relationships ?? []).filter((shape) => shape.type === NESTED_RELATION && shape.count > 0)
  const labels = new Set<string>()
  const queue = [label]
  while (queue.length) {
    const parent = queue.shift()!
    for (const edge of edges) {
      if (edge.sourceLabel === parent && !labels.has(edge.targetLabel)) {
        labels.add(edge.targetLabel)
        queue.push(edge.targetLabel)
      }
    }
  }
  return labels
}

/** The child labels in engine documents, at any depth. */
export function childLabelsOf(documents: Array<Record<string, unknown>>, into = new Set<string>()): Set<string> {
  for (const document of documents) {
    for (const [key, value] of Object.entries(document)) {
      const children = (Array.isArray(value) ? value : [value]).filter(isPlainObject)
      if (children.length) {
        into.add(key)
        childLabelsOf(children, into)
      }
    }
  }
  return into
}

/** Every child of an engine document as `<label>\u0000<external_id>`, at any depth: a child is kept by label and id. */
export function childKeysOf(document: Record<string, unknown>, into = new Set<string>()): Set<string> {
  for (const [key, value] of Object.entries(document)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isPlainObject(child)) {
        if (typeof child.external_id === 'string') {
          into.add(`${key}\u0000${child.external_id}`)
        }
        childKeysOf(child, into)
      }
    }
  }
  return into
}

/** The number of records an ingest of these documents writes: each root and each child. */
export function recordCountOf(documents: Array<Record<string, unknown>>): number {
  return documents.reduce((count, document) => count + 1 + childIdsOf(document).size, 0)
}

/**
 * Delete the children of these roots (documents of `label`, just ingested in
 * full) that they no longer hold, among records of `childLabels`; returns how many.
 */
export async function removeStaleChildren(
  engine: EngineClient,
  label: string,
  documents: Array<Record<string, unknown>>,
  childLabels: Set<string>
): Promise<number> {
  const labels = [...childLabelsOf(documents, new Set(childLabels))].sort()
  if (labels.length === 0) {
    return 0
  }
  const current = new Map<string, Set<string>>()
  for (const document of documents) {
    current.set(childPrefix(label, String(document.external_id)), childKeysOf(document))
  }
  const stale = new Map<string, string[]>()
  const prefixes = [...current.keys()]
  for (let start = 0; start < prefixes.length; start += PREFIXES_PER_QUERY) {
    const group = prefixes.slice(start, start + PREFIXES_PER_QUERY)
    const predicate = { $or: group.map((prefix) => ({ external_id: { $startsWith: prefix } })) }
    for (let offset = 0; ; offset += PAGE) {
      const page = await engine.records({ labels, predicate, offset, limit: PAGE })
      for (const record of page.records) {
        const id = record.properties.external_id
        if (typeof id !== 'string') {
          continue
        }
        // The root's prefix is its first two parts: neither holds a `/`.
        const prefix = `${id.split('/', 2).join('/')}/`
        const keep = current.get(prefix)
        // By label and id: a nested object renamed in fields keeps its ids under a new label, and the old-label record goes.
        if (keep && labels.includes(record.label) && id.startsWith(prefix) && !keep.has(`${record.label}\u0000${id}`)) {
          stale.set(record.label, [...(stale.get(record.label) ?? []), id])
        }
      }
      if (page.records.length < PAGE) {
        break
      }
    }
  }
  let removed = 0
  for (const [childLabel, ids] of stale) {
    for (let start = 0; start < ids.length; start += IDS_PER_DELETE) {
      const result = await engine.deleteRecords({ labels: [childLabel], predicate: { external_id: { $in: ids.slice(start, start + IDS_PER_DELETE) } } })
      removed += result.affected
    }
  }
  return removed
}
