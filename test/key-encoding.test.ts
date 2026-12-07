import { readFileSync } from 'node:fs'

import { BSON } from 'mongodb'
import { describe, expect, it } from 'vitest'

import { childKey, encodeKey, engineDocument, hashKey, KeyEncodingError, parseAgentConfig, RushDBAgent } from '../src/agent'
import { childLabel } from '../src/agent/engine-document'
import { propertyName } from '../src/runtime/mapper'

import type { AgentSourceConfig, AgentStreamConfig } from '../src/agent'

const vectors = JSON.parse(readFileSync('test/vectors/key-encoding.json', 'utf8')) as {
  version: number
  roots: Array<{ name: string; _id: unknown; externalId?: string; refused?: string }>
  children: Array<{ name: string; rootLabel: string; rootKey: string; path: Array<string | number>; externalId: string }>
  hashed: Array<{ name: string; hashKey: string; rootKey: string; externalId: string }>
  names: Array<{ name: string; source: string; property: string; childLabel: string }>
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

  for (const vector of vectors.names) {
    it(`name: ${vector.name}`, () => {
      expect([propertyName(vector.source), childLabel(vector.source)]).toEqual([vector.property, vector.childLabel])
    })
  }

  it('names properties and child labels in engine documents as the name vectors say', () => {
    const source = { name: 'crm', type: 'mongodb', url: 'mongodb://x', streams: [] } as unknown as AgentSourceConfig
    const stream = { name: 'accounts', label: 'ACCOUNT', collection: 'accounts', id: 'id', batchSize: 10, relations: [{ type: 'HOLDS', target: 'crm.clients', field: 'clientId' }] } as unknown as AgentStreamConfig
    const document = engineDocument(source, stream, {
      _id: 'a1',
      clientId: 'c1',
      riskProfile: 'low',
      portfolioSettings: { rebalanceDay: 3, targetMix: { equityPct: 60 } },
      holdings: [{ assetID: 'AAA' }]
    }) as any
    expect(Object.keys(document).sort()).toEqual(['HOLDINGS', 'PORTFOLIO_SETTINGS', 'client_id', 'external_id', 'risk_profile'])
    // A relation field stays a property, under its snake_case name.
    expect(document.client_id).toBe('c1')
    expect(document.PORTFOLIO_SETTINGS).toMatchObject({ rebalance_day: 3, TARGET_MIX: { equity_pct: 60 } })
    expect(document.HOLDINGS[0]).toMatchObject({ asset_id: 'AAA' })
  })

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

  describe('on the default target (RushDB)', () => {
    const config = parseAgentConfig(
      `
rushdb: { url: https://rushdb.example.com, token: rag_x_secretsecretsecretsecret }
sources:
  - name: crm
    type: mongodb
    url: mongodb://reader@mongo.internal:27017/crm
    streams:
      - { name: clients, label: CLIENT, collection: clients }
      - name: accounts
        label: ACCOUNT
        collection: accounts
        relations: [{ type: HOLDS, target: crm.clients, field: clientId, direction: in }]
`,
      {}
    )
    const [clients, accounts] = config.sources[0].streams
    const setup = () => {
      const logs: string[] = []
      const agent = new RushDBAgent({ config, log: (message) => logs.push(message) })
      const prepare = (stream: typeof clients, rows: Array<Record<string, unknown>>) => agent.prepare(config.sources[0], stream, rows, { mode: 'auto' }, 'project-key').records
      return { logs, prepare }
    }

    it('sends a string id and a string reference as the vectors say, even one that reads as a datetime', () => {
      const { prepare } = setup()
      for (const vector of vectors.roots.filter((root) => typeof root._id === 'string')) {
        const [client] = prepare(clients, [{ _id: vector._id }])
        const [account] = prepare(accounts, [{ _id: 'a1', clientId: vector._id, opened: '2024-01-02 03:04:05' }])
        expect([vector.name, client.externalId, account.properties.client_id]).toEqual([vector.name, vector.externalId, vector.externalId])
        // Values that are not keys keep their datetime form.
        expect(account.properties.opened).toBe('2024-01-02T03:04:05Z')
      }
    })

    it('warns once per stream when a key is sent differently than before 0.4, naming both forms', () => {
      const { logs, prepare } = setup()
      prepare(clients, [{ _id: 'client-1' }, { _id: '2024-01-02 03:04:05' }, { _id: '2024-01-03 03:04:05' }])
      prepare(accounts, [{ _id: 'a1', clientId: ['c1', '2024-01-02 03:04:05'] }])
      expect(logs).toEqual([
        'crm.clients: _id "2024-01-02 03:04:05" is sent as it is now; before rushdb-sync 0.4 it was sent as "2024-01-02T03:04:05Z", so records synced before keep that id next to the new ones (docs/sync.md: ids that read as datetimes)',
        'crm.accounts: clientId ["c1","2024-01-02 03:04:05"] is sent as it is now; before rushdb-sync 0.4 it was sent as ["c1","2024-01-02T03:04:05Z"], so records synced before keep that id next to the new ones (docs/sync.md: ids that read as datetimes)'
      ])
    })
  })
})
