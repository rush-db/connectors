import { readFileSync } from 'node:fs'

import { BSON } from 'mongodb'
import { describe, expect, it } from 'vitest'

import { childKey, encodeKey, engineDocument, hashKey, KeyEncodingError } from '../src/agent'

import type { AgentSourceConfig, AgentStreamConfig } from '../src/agent'

const vectors = JSON.parse(readFileSync('test/vectors/key-encoding.json', 'utf8')) as {
  version: number
  roots: Array<{ name: string; _id: unknown; externalId?: string; refused?: string }>
  children: Array<{ name: string; rootLabel: string; rootKey: string; path: Array<string | number>; externalId: string }>
  hashed: Array<{ name: string; hashKey: string; rootKey: string; externalId: string }>
}

/** A root id as each reader meets it: canonical Extended JSON and a driver read (BSON, with and without bigint). Relaxed Extended JSON is lossy above 2^53, so it is not one. */
function decodings(id: unknown) {
  const text = JSON.stringify({ _id: id })
  const document = BSON.EJSON.parse(text, { relaxed: false })
  const bytes = BSON.serialize(document)
  return {
    canonical: document._id,
    driver: BSON.deserialize(bytes)._id,
    bigint: BSON.deserialize(bytes, { useBigInt64: true })._id
  }
}

describe('key encoding golden vectors', () => {
  it('is version 1', () => {
    expect(vectors.version).toBe(1)
  })

  for (const vector of vectors.roots) {
    it(`root: ${vector.name}`, () => {
      for (const [form, value] of Object.entries(decodings(vector._id))) {
        if (vector.refused) {
          const error: unknown = (() => {
            try {
              encodeKey(value)
            } catch (caught) {
              return caught
            }
          })()
          expect([form, error instanceof KeyEncodingError && error.type]).toEqual([form, vector.refused])
        } else {
          expect([form, encodeKey(value)]).toEqual([form, vector.externalId])
        }
      }
    })
  }

  for (const vector of vectors.children) {
    it(`child: ${vector.name}`, () => {
      expect(childKey(vector.rootLabel, vector.rootKey, vector.path)).toBe(vector.externalId)
    })
  }

  for (const vector of vectors.hashed) {
    it(`hashed: ${vector.name}`, () => {
      expect(hashKey(vector.rootKey, vector.hashKey)).toBe(vector.externalId)
    })
  }

  it('never gives two vectors the same id (a dotted key and its nesting, two labels, two compound ids)', () => {
    expect(new Set(vectors.children.map((vector) => vector.externalId)).size).toBe(vectors.children.length)
    expect(new Set(vectors.hashed.map((vector) => vector.externalId)).size).toBe(vectors.hashed.length)
    const roots = vectors.roots.filter((vector) => vector.externalId !== undefined && !vector.name.startsWith('UUID as') && !vector.name.startsWith('ObjectId is'))
    expect(new Set(roots.map((vector) => vector.externalId)).size).toBe(roots.length)
  })

  it('is what engine documents carry', () => {
    const source = { name: 'crm', type: 'mongodb', url: 'mongodb://x', streams: [] } as unknown as AgentSourceConfig
    const stream = { name: 'clients', label: 'CLIENT', collection: 'clients', id: 'id', batchSize: 10 } as AgentStreamConfig
    const row = BSON.deserialize(
      BSON.serialize(
        BSON.EJSON.parse(
          JSON.stringify({
            _id: { $oid: '65f0a1b2c3d4e5f601234567' },
            'a.b': { x: 1 },
            a: { b: { x: 2 } },
            addresses: [{ city: 'Springfield' }, { city: 'Shelbyville', geo: { zone: 'n' } }]
          }),
          { relaxed: false }
        )
      )
    )
    const document = engineDocument(source, stream, row) as any
    const expected = (name: string) => vectors.children.find((vector) => vector.name === name)!.externalId
    expect(document.external_id).toBe('65f0a1b2c3d4e5f601234567')
    expect(document.A_B.external_id).toBe(expected('key holding a dot'))
    expect(document.A.B.external_id).toBe(expected('nesting that the dotted key must not collide with'))
    expect(document.ADDRESSES[0].external_id).toBe(expected('array element (by position)'))
    expect(document.ADDRESSES[1].GEO.external_id).toBe(expected('object inside an array element'))
  })
})
