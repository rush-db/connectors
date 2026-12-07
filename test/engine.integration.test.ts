import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { EngineClient, parseAgentConfig, RushDBAgent } from '../src/agent'

import type { AgentStreamConfig, Position, Row, SourceDriver } from '../src/agent'

/*
 * Opt-in: runs against a real multitenant engine, in a throwaway tenant it
 * purges afterwards.
 *
 *   docker run -d --rm -p 127.0.0.1:3000:3000 -e RUSHDB_TOKEN="$TOKEN" rushdb/rushdb:3.0.17 --multitenant --pgwire-port 0
 *   RUSHDB_ENGINE_URL=http://127.0.0.1:3000 RUSHDB_ENGINE_TOKEN="$TOKEN" pnpm vitest run test/engine.integration.test.ts
 *
 * The engine refuses its default token on a published port, and a multitenant
 * pgwire listener without TLS; the test needs neither.
 */
const url = process.env.RUSHDB_ENGINE_URL
const token = process.env.RUSHDB_ENGINE_TOKEN ?? 'local-token'
const tenant = `connectors-itest-${randomUUID()}`

const clients: Row[] = Array.from({ length: 30 }, (_, index) => ({
  _id: `c${String(index).padStart(3, '0')}`,
  name: `Client ${index}`,
  riskProfile: index % 3 ? 'low' : 'high',
  contact: { city: index % 2 ? 'Springfield' : 'Shelbyville', email: `client${index}@example.test` },
  holdings: [{ symbol: 'AAA', qty: index }, { symbol: 'BBB', qty: 1 }]
}))
const accounts: Row[] = clients.map((client, index) => ({ _id: `a${String(index).padStart(3, '0')}`, clientId: client._id, balance: index * 10 }))

const memoryDriver = (tables: Record<string, Row[]>): SourceDriver => ({
  connect: async () => 'memory',
  close: async () => undefined,
  sample: async (stream: AgentStreamConfig, limit: number) => tables[stream.collection!].slice(0, limit),
  page: async (stream: AgentStreamConfig, after: Position, limit: number) =>
    tables[stream.collection!].filter((row) => after.id === undefined || String(row._id) > String(after.id)).slice(0, limit)
})

describe.skipIf(!url)('engine target against a running engine', () => {
  // Built inside the suite: without RUSHDB_ENGINE_URL nothing here runs, not even at collection.
  let engine: EngineClient
  let agent: RushDBAgent
  const total = async (label: string) =>
    (await engine.execute<{ total: number }>({ kind: 'query', query: { kind: 'records', query: { labels: [label], limit: 1 } } })).total

  beforeAll(() => {
    engine = new EngineClient(url!, token, tenant)
    const config = parseAgentConfig(
      `
rushdb: { target: engine, url: ${url}, tenant: ${tenant}, token: ${token}, allowInsecure: true }
sources:
  - name: wealth
    type: mongodb
    url: mongodb://unused
    streams:
      - { name: clients, label: CLIENT, collection: clients, batchSize: 7 }
      - name: accounts
        label: ACCOUNT
        collection: accounts
        relations: [{ type: HOLDS, target: wealth.clients, field: clientId, direction: in }]
`,
      {}
    )
    agent = new RushDBAgent({ engine, config, driverFor: () => memoryDriver({ clients, accounts }), log: () => undefined })
  })

  afterAll(async () => {
    await engine?.execute({ kind: 'purgeTenant' }).catch(() => undefined)
  })

  it('snapshots twice into the same records and relationships', async () => {
    await agent.connect()
    const counts = async () => Object.fromEntries(await Promise.all(['CLIENT', 'CONTACT', 'HOLDINGS', 'ACCOUNT'].map(async (label) => [label, await total(label)])))
    await agent.cycle()
    const first = await counts()
    expect(first).toEqual({ CLIENT: 30, CONTACT: 30, HOLDINGS: 60, ACCOUNT: 30 })
    await agent.cycle()
    expect(await counts()).toEqual(first)
    // Every HOLDS edge already exists on the second run.
    const link = await engine.link({
      relationType: 'HOLDS',
      source: { label: 'ACCOUNT', property: 'client_id' },
      target: { label: 'CLIENT', property: 'external_id' },
      direction: 'in'
    })
    expect(link).toMatchObject({ kind: 'linked', created: 0, skippedExisting: 30 })
    // The doctrine applied: the email looks personal and has no rule.
    const contact = await engine.execute<{ records: Array<Record<string, unknown>> }>({
      kind: 'query',
      query: { kind: 'records', query: { labels: ['CONTACT'], limit: 100 } }
    })
    expect(JSON.stringify(contact.records)).not.toContain('example.test')
  })

  it('removes the nested records a re-synced document no longer holds, and only those', async () => {
    // Another writer's record whose id reads like a child of c000's.
    await engine.ingest('OTHER', [{ external_id: 'CLIENT/c000/note', text: 'kept' }], { mergeBy: ['external_id'] })
    // Even clients keep one holding, odd ones lose their contact.
    for (const [index, client] of clients.entries()) {
      clients[index] = index % 2 ? { ...client, contact: undefined } : { ...client, holdings: [{ symbol: 'AAA', qty: index }] }
    }
    await agent.cycle()
    expect(await total('CLIENT')).toBe(30)
    expect(await total('CONTACT')).toBe(15)
    expect(await total('HOLDINGS')).toBe(45)
    const holdings = await engine.records({ labels: ['HOLDINGS'], predicate: { external_id: { $startsWith: 'CLIENT/c000/' } } })
    expect(holdings.records.map((record) => record.properties.external_id)).toEqual(['CLIENT/c000/holdings/#0'])
    expect(await total('OTHER')).toBe(1)
    // The links of the remaining records are intact.
    const link = await engine.link({
      relationType: 'HOLDS',
      source: { label: 'ACCOUNT', property: 'client_id' },
      target: { label: 'CLIENT', property: 'external_id' },
      direction: 'in'
    })
    expect(link).toMatchObject({ created: 0, skippedExisting: 30 })
    await agent.close()
  })

  it('removes the old-label records when nested objects are renamed in fields', async () => {
    const config = parseAgentConfig(
      `
rushdb: { target: engine, url: ${url}, tenant: ${tenant}, token: ${token}, allowInsecure: true }
sources:
  - name: wealth
    type: mongodb
    url: mongodb://unused
    streams:
      - name: clients
        label: CLIENT
        collection: clients
        batchSize: 7
        fields: { contact: { as: person }, holdings: { as: positions } }
      - name: accounts
        label: ACCOUNT
        collection: accounts
        relations: [{ type: HOLDS, target: wealth.clients, field: clientId, direction: in }]
`,
      {}
    )
    const renamed = new RushDBAgent({ engine, config, driverFor: () => memoryDriver({ clients, accounts }), log: () => undefined })
    await renamed.connect()
    await renamed.cycle()
    // After the previous test: 15 contacts, 45 holdings; the same records now carry the new labels.
    expect(await Promise.all(['PERSON', 'POSITIONS', 'CONTACT', 'HOLDINGS', 'OTHER'].map(total))).toEqual([15, 45, 0, 0, 1])
    await renamed.close()
  })
})
