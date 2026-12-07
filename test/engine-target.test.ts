import { describe, expect, it } from 'vitest'

import { Decimal128, ObjectId } from 'mongodb'

import { EngineApiError, EngineClient, engineDocument, hashKey, ingestChunks, parseAgentConfig, removeStaleChildren, RushDBAgent } from '../src/agent'
import { hashPiiValue } from '../src/pii'
import { createMockFetch, noSleep } from '../src/testing'

import type { AgentStreamConfig, Position, Row, SourceDriver } from '../src/agent'

const CONFIG = `
rushdb:
  target: engine
  url: http://127.0.0.1:3000
  tenant: crm-data
  token: \${ENGINE_TOKEN}
  hashKey: demo-hash-key-0123456789
  allowInsecure: true
sources:
  - name: wealth
    type: mongodb
    url: mongodb://reader@mongo.internal:27017/wealth
    streams:
      - name: clients
        label: CLIENT
        collection: clients
        batchSize: 2
        fields:
          contact.email: hash
          kyc: drop
          name: keep
      - name: accounts
        label: ACCOUNT
        collection: accounts
        relations:
          - { type: HOLDS, target: wealth.clients, field: clientId, direction: in }
`

const env = { ENGINE_TOKEN: 'local-token' }

const clients: Row[] = [
  {
    _id: 'c1',
    name: 'Avery Example',
    riskProfile: 'high',
    contact: { email: 'avery@example.test', phone: '+1 555 0100', city: 'Springfield' },
    kyc: { ssn: '900-00-0001', dob: '1970-01-01' },
    tags: ['vip', 'legacy'],
    holdings: [{ symbol: 'AAA', qty: 3 }, { symbol: 'BBB', qty: 1 }]
  },
  { _id: 'c2', name: 'Blake Example', riskProfile: 'low', contact: { city: 'Shelbyville' } },
  { _id: 'c3', name: 'Casey Example', riskProfile: 'low' }
]
const accounts: Row[] = [
  { _id: 'a1', clientId: 'c1', type: 'brokerage', balance: 1200.5, accountNumber: 'XX00TEST0000000001' },
  { _id: 'a2', clientId: 'c2', type: 'savings', balance: 10 }
]

function memoryDriver(tables: Record<string, Row[]>): SourceDriver {
  return {
    connect: async () => 'memory 1.0',
    close: async () => undefined,
    sample: async (stream: AgentStreamConfig, limit: number) => (tables[stream.collection!] ?? []).slice(0, limit),
    page: async (stream: AgentStreamConfig, after: Position, limit: number) =>
      (tables[stream.collection!] ?? []).filter((row) => after.id === undefined || String(row._id) > String(after.id)).slice(0, limit)
  }
}

type Stored = { id: string; label: string; properties: Record<string, unknown> }

/** The engine's records as the fake keeps them: merged by label and external_id, children as their own records. */
function ingestInto(store: Map<string, Stored>, label: string, document: Record<string, unknown>, edges = new Set<string>()): number {
  const properties: Record<string, unknown> = {}
  let count = 1
  for (const [key, value] of Object.entries(document)) {
    const children = Array.isArray(value) && value.some((item) => item && typeof item === 'object') ? value : value && typeof value === 'object' && !Array.isArray(value) ? [value] : undefined
    if (children) {
      edges.add(`${label}\u0000${key}`)
      children.forEach((child) => (count += ingestInto(store, key, child as Record<string, unknown>, edges)))
    } else {
      properties[key] = value
    }
  }
  const key = `${label}\u0000${String(document.external_id)}`
  store.set(key, { id: store.get(key)?.id ?? `r${store.size}`, label, properties })
  return count
}

function matches(record: Stored, predicate: any): boolean {
  if (predicate.$or) {
    return predicate.$or.some((part: any) => matches(record, part))
  }
  const id = String(record.properties.external_id)
  const condition = predicate.external_id
  // As the engine: `$startsWith` ignores case, `$in` is exact.
  return condition.$startsWith !== undefined ? id.toLowerCase().startsWith(condition.$startsWith.toLowerCase()) : condition.$in.includes(id)
}

function setup(
  options: { fail?: (operation: any) => { status: number; body: unknown } | undefined; tables?: Record<string, Row[]>; count?: (count: number) => number } = {}
) {
  const requests: any[] = []
  const store = new Map<string, Stored>()
  // Parent → child label shapes, as the schema catalog reports them.
  const edges = new Set<string>()
  const fetch = createMockFetch([
    {
      method: 'POST',
      path: '/protocol/v1/execute',
      respond: ({ body }) => {
        const operation = (body as any).operation
        requests.push(body)
        const failure = options.fail?.(operation)
        if (failure) {
          return failure
        }
        const select = (query: any) => [...store.values()].filter((record) => (!query.labels || query.labels.includes(record.label)) && matches(record, query.predicate))
        let response: unknown
        if (operation.kind === 'ingest') {
          const count = operation.ingest.documents.reduce((sum: number, document: any) => sum + ingestInto(store, operation.ingest.label, document, edges), 0)
          response = { kind: 'ingested', count: options.count?.(count) ?? count, relationships: 0, records: [] }
        } else if (operation.kind === 'describe' && operation.describe.kind === 'schema') {
          const relationships = [...edges].map((edge) => edge.split('\u0000')).map(([sourceLabel, targetLabel]) => ({ sourceLabel, targetLabel, type: '__RUSHDB__RELATION__DEFAULT__', count: 1 }))
          response = { kind: 'schema', schema: { labels: [], properties: [], relationships } }
        } else if (operation.kind === 'query') {
          const { offset = 0, limit = Infinity } = operation.query.query
          const found = select(operation.query.query)
          response = { kind: 'records', records: found.slice(offset, offset + limit), total: found.length }
        } else if (operation.mutation.kind === 'deleteRecords') {
          const found = select(operation.mutation.query)
          found.forEach((record) => store.delete(`${record.label}\u0000${String(record.properties.external_id)}`))
          response = { kind: 'mutation', affected: found.length }
        } else {
          response = { kind: 'linked', created: 2, skippedExisting: 0 }
        }
        return { body: { protocolVersion: 1, response } }
      }
    }
  ])
  const config = parseAgentConfig(CONFIG, env)
  const target = config.rushdb as Extract<typeof config.rushdb, { target: 'engine' }>
  const engine = new EngineClient(target.url, target.token, target.tenant, { fetch, sleep: noSleep })
  const logs: string[] = []
  const agent = new RushDBAgent({ engine, config, driverFor: () => memoryDriver(options.tables ?? { clients, accounts }), log: (message) => logs.push(message) })
  const ids = (label: string) => [...store.values()].filter((record) => record.label === label).map((record) => record.properties.external_id).sort()
  return { agent, requests, fetch, config, store, ids, logs, engine }
}

describe('engine target config', () => {
  it('parses the engine target and keeps configs without a target on RushDB', () => {
    const config = parseAgentConfig(CONFIG, env)
    expect(config.rushdb).toMatchObject({ target: 'engine', tenant: 'crm-data', token: 'local-token', intervalMinutes: 60 })
    expect(config.sources[0].streams[0].fields).toEqual({ 'contact.email': 'hash', kyc: 'drop', name: 'keep' })
    const platform = parseAgentConfig(
      `rushdb: { url: https://rushdb.example.com, token: rag_x_secretsecretsecretsecret }\nsources: [{ name: s, type: postgres, url: postgres://r@db/app, streams: [{ name: t, label: T, table: t }] }]`,
      {}
    )
    expect(platform.rushdb.target).toBe('platform')
  })

  it('refuses deleted: with the engine target, fields: without it, and plain http unless allowed', () => {
    expect(() => parseAgentConfig(CONFIG.replace('batchSize: 2', 'batchSize: 2\n        deleted: { column: removed }'), env)).toThrow(
      /deleted is not supported with the engine target/
    )
    const platform = CONFIG.replace('target: engine', 'target: platform').replace('${ENGINE_TOKEN}', 'rag_x_secretsecretsecretsecret')
    expect(() => parseAgentConfig(platform, env)).toThrow(/fields is for the engine target/)
    expect(() => parseAgentConfig(CONFIG.replace('  allowInsecure: true\n', ''), env)).toThrow(/https/)
    expect(() => parseAgentConfig(CONFIG.replace('  tenant: crm-data\n', ''), env)).not.toThrow()
  })
})

describe('engine documents', () => {
  const config = parseAgentConfig(CONFIG, env)
  const [clientStream, accountStream] = config.sources[0].streams

  it('nests objects as child records with derived external ids, and applies the doctrine by path', () => {
    const document = engineDocument(config.sources[0], clientStream, clients[0], 'demo-hash-key-0123456789')
    expect(document).toEqual({
      external_id: 'c1',
      name: 'Avery Example',
      risk_profile: 'high',
      tags: ['vip', 'legacy'],
      CONTACT: {
        external_id: 'CLIENT/c1/contact',
        email: hashPiiValue('avery@example.test', 'demo-hash-key-0123456789'),
        city: 'Springfield'
      },
      HOLDINGS: [
        { external_id: 'CLIENT/c1/holdings/#0', symbol: 'AAA', qty: 3 },
        { external_id: 'CLIENT/c1/holdings/#1', symbol: 'BBB', qty: 1 }
      ]
    })
    // kyc is dropped whole; the phone has no rule and looks personal.
    expect(JSON.stringify(document)).not.toMatch(/900-00-0001|1970-01-01|555 0100|avery@/)
  })

  it('drops hash fields without a hash key, and drops PII-looking fields nobody listed', () => {
    const document = engineDocument(config.sources[0], clientStream, clients[0]) as any
    expect(document.CONTACT).toEqual({ external_id: 'CLIENT/c1/contact', city: 'Springfield' })
    const account = engineDocument(config.sources[0], accountStream, accounts[0]) as any
    expect(account).toEqual({ external_id: 'a1', client_id: 'c1', type: 'brokerage', balance: 1200.5 })
  })

  it('keeps a field the doctrine lists as keep even when its name looks personal', () => {
    const stream = { ...accountStream, fields: { accountNumber: 'keep' as const } }
    expect(engineDocument(config.sources[0], stream, accounts[0])).toMatchObject({ account_number: 'XX00TEST0000000001' })
  })

  it('keeps arrays of scalars as properties and stores mixed arrays as JSON', () => {
    const document = engineDocument(config.sources[0], clientStream, { _id: 'c9', notes: [1, 'a', null], mixed: [{ a: 1 }, 2] }) as any
    expect(document).toEqual({ external_id: 'c9', notes: [1, 'a', null], mixed: '[{"a":1},2]' })
  })

  it('has no document for a row without an id', () => {
    expect(engineDocument(config.sources[0], clientStream, { name: 'x' })).toBeUndefined()
  })
})

describe('engine cycle', () => {
  it('ingests every stream merged by external_id, then links relations, in Protocol v1 envelopes', async () => {
    const { agent, requests, fetch } = setup()
    await agent.connect()
    const report = await agent.cycle()
    expect(report).toEqual({
      status: 'completed',
      streams: { 'wealth.clients': { sent: 3, written: 3 }, 'wealth.accounts': { sent: 2, written: 2 } }
    })
    const ingests = requests.filter((request) => request.operation.kind === 'ingest')
    // batchSize 2: the clients come in two pages.
    expect(ingests.map((request) => [request.operation.ingest.label, request.operation.ingest.documents.length])).toEqual([
      ['CLIENT', 2],
      ['CLIENT', 1],
      ['ACCOUNT', 2]
    ])
    for (const request of requests) {
      expect(request.protocolVersion).toBe(1)
      expect(request.context).toEqual({ scope: 'crm-data' })
    }
    expect(ingests[0].operation.ingest.options).toEqual({ mergeBy: ['external_id'], mergeStrategy: 'rewrite' })
    expect(requests.at(-1).operation).toEqual({
      kind: 'mutate',
      mutation: {
        kind: 'linkRecords',
        command: {
          relationType: 'HOLDS',
          source: { label: 'ACCOUNT', property: 'client_id' },
          target: { label: 'CLIENT', property: 'external_id' },
          direction: 'in'
        }
      }
    })
    expect(fetch.calls[0].url).toBe('http://127.0.0.1:3000/protocol/v1/execute')
    expect(fetch.calls[0].headers).toMatchObject({ authorization: 'Bearer local-token', 'x-rushdb-tenant': 'crm-data' })
    // Dropped fields never leave; hashed ones leave hashed.
    const sent = JSON.stringify(requests)
    expect(sent).not.toMatch(/900-00-0001|1970-01-01|avery@example\.test|555 0100|XX00TEST/)
    expect(sent).toContain(hashPiiValue('avery@example.test', 'demo-hash-key-0123456789'))
  })

  it('sends the same requests on a second run, so a re-run updates instead of duplicating', async () => {
    const { agent, requests } = setup()
    await agent.connect()
    // The first run reads an empty schema; from the second on, every run is the same.
    await agent.cycle()
    requests.splice(0)
    await agent.cycle()
    const first = JSON.stringify(requests.splice(0))
    await agent.cycle()
    expect(JSON.stringify(requests)).toBe(first)
  })

  it('stops the run with the engine error on a non-2xx answer', async () => {
    const { agent, requests } = setup({
      fail: (operation) =>
        operation.kind === 'ingest' && operation.ingest.label === 'ACCOUNT' ?
          { status: 401, body: { protocolVersion: 1, error: { code: 'unauthorized', message: 'capability lacks write', retryable: false } } }
        : undefined
    })
    await agent.connect()
    const error = await agent.cycle().catch((caught) => caught)
    expect(error).toBeInstanceOf(EngineApiError)
    expect(error).toMatchObject({ status: 401, code: 'unauthorized', message: 'RushDB engine: capability lacks write' })
    // Nothing after the failure: no link.
    expect(requests.some((request) => request.operation.kind === 'mutate')).toBe(false)
  })

  it('retries what the engine marks retryable', async () => {
    let conflicts = 1
    const { agent } = setup({
      fail: (operation) =>
        operation.kind === 'ingest' && conflicts-- > 0 ?
          { status: 409, body: { protocolVersion: 1, error: { code: 'write_conflict', message: 'retry', retryable: true } } }
        : undefined
    })
    await agent.connect()
    expect((await agent.cycle()).status).toBe('completed')
  })

  it('needs RushDB for field reports', async () => {
    const { agent } = setup()
    await agent.connect()
    await expect(agent.reportFields()).rejects.toThrow(/platform target/)
  })
})

describe('stale nested children', () => {
  const client = (id: string, extra: Row = {}): Row => ({ _id: id, name: `Client ${id}`, ...extra })

  it('removes the children a re-synced root no longer holds: past the end of a shrunk array, a nested object gone, and their own children', async () => {
    const tables = {
      clients: [
        client('c1', { contact: { city: 'Springfield', geo: { zone: 'n' } }, holdings: [{ symbol: 'AAA' }, { symbol: 'BBB' }, { symbol: 'CCC' }] }),
        client('c2', { contact: { city: 'Shelbyville' }, holdings: [{ symbol: 'AAA' }] })
      ],
      accounts: []
    }
    const { agent, ids } = setup({ tables })
    await agent.connect()
    await agent.cycle()
    expect(ids('HOLDINGS')).toEqual(['CLIENT/c1/holdings/#0', 'CLIENT/c1/holdings/#1', 'CLIENT/c1/holdings/#2', 'CLIENT/c2/holdings/#0'])
    expect(ids('GEO')).toEqual(['CLIENT/c1/contact/geo'])
    tables.clients[0] = client('c1', { holdings: [{ symbol: 'AAA' }] })
    const report = await agent.cycle()
    expect(report.status).toBe('completed')
    expect(ids('HOLDINGS')).toEqual(['CLIENT/c1/holdings/#0', 'CLIENT/c2/holdings/#0'])
    // Another root's children stay.
    expect(ids('CONTACT')).toEqual(['CLIENT/c2/contact'])
    expect(ids('GEO')).toEqual([])
    expect(ids('CLIENT')).toEqual(['c1', 'c2'])
  })

  it('never touches the children of another root, even one whose id differs only in case or extends this one', async () => {
    const tables = {
      clients: [client('C1', { holdings: [{ symbol: 'A' }, { symbol: 'B' }] }), client('c1', { holdings: [{ symbol: 'A' }, { symbol: 'B' }] }), client('c10', { holdings: [{ symbol: 'A' }, { symbol: 'B' }] })],
      accounts: []
    }
    const { agent, ids } = setup({ tables })
    await agent.connect()
    await agent.cycle()
    tables.clients[1] = client('c1', { holdings: [] })
    await agent.cycle()
    expect(ids('HOLDINGS')).toEqual(['CLIENT/C1/holdings/#0', 'CLIENT/C1/holdings/#1', 'CLIENT/c10/holdings/#0', 'CLIENT/c10/holdings/#1'])
  })

  it('keeps old children when the ingest was not complete: fewer records than sent, or a retried request', async () => {
    for (const variant of ['count', 'retry'] as const) {
      const tables = { clients: [client('c1', { holdings: [{ symbol: 'A' }, { symbol: 'B' }] })], accounts: [] as Row[] }
      let second = false
      let conflicts = 1
      const { agent, ids, logs } = setup({
        tables,
        count: (count) => (variant === 'count' && second ? count - 1 : count),
        fail: (operation) =>
          variant === 'retry' && second && operation.kind === 'ingest' && conflicts-- > 0 ?
            { status: 409, body: { protocolVersion: 1, error: { code: 'write_conflict', message: 'retry', retryable: true } } }
          : undefined
      })
      await agent.connect()
      await agent.cycle()
      second = true
      tables.clients = [client('c1', { holdings: [{ symbol: 'A' }] })]
      expect((await agent.cycle()).status).toBe('completed')
      expect([variant, ids('HOLDINGS')]).toEqual([variant, ['CLIENT/c1/holdings/#0', 'CLIENT/c1/holdings/#1']])
      expect(logs.some((line) => line.includes('kept the old nested records'))).toBe(true)
    }
  })

  it('cleans up the other rows of a page that has a row without an id, which has no children to keep', async () => {
    const tables = { clients: [client('c1', { holdings: [{ symbol: 'A' }, { symbol: 'B' }] })] as Row[], accounts: [] as Row[] }
    const { agent, ids, logs } = setup({ tables })
    await agent.connect()
    await agent.cycle()
    tables.clients = [client('c1', { holdings: [{ symbol: 'A' }] }), { name: 'no id' }]
    expect((await agent.cycle()).status).toBe('completed')
    expect(ids('HOLDINGS')).toEqual(['CLIENT/c1/holdings/#0'])
    expect(logs).toContain('wealth.clients: A row without id')
  })

  it("never deletes another writer's record, whatever its id, nor a label the stream's documents do not produce", async () => {
    const tables = { clients: [client('c1', { holdings: [{ symbol: 'A' }] })], accounts: [] as Row[] }
    const { agent, ids, store } = setup({ tables })
    await agent.connect()
    await agent.cycle()
    for (const [label, id] of [['OTHER', 'CLIENT/c1/note'], ['OTHER', 'CLIENT/c1/holdings/#5']]) {
      store.set(`${label}\u0000${id}`, { id, label, properties: { external_id: id } })
    }
    tables.clients = [client('c1', { holdings: [] })]
    await agent.cycle()
    expect(ids('HOLDINGS')).toEqual([])
    expect(ids('OTHER')).toEqual(['CLIENT/c1/holdings/#5', 'CLIENT/c1/note'])
  })

  it('matches a root by its exact id: the children of a root that differs only in case, in another page, stay', async () => {
    // batchSize 2: C1 and b1 in one page, c1 alone in the next.
    const holdings = [{ symbol: 'A' }, { symbol: 'B' }]
    const tables = { clients: [client('C1', { holdings }), client('b1', { holdings }), client('c1', { holdings })], accounts: [] as Row[] }
    const { agent, ids } = setup({ tables })
    await agent.connect()
    await agent.cycle()
    tables.clients[2] = client('c1', { holdings: [] })
    await agent.cycle()
    expect(ids('HOLDINGS')).toEqual(['CLIENT/C1/holdings/#0', 'CLIENT/C1/holdings/#1', 'CLIENT/b1/holdings/#0', 'CLIENT/b1/holdings/#1'])
  })

  it('removes the old-label records when a nested object is renamed in fields: same ids, new label', async () => {
    const tables = { clients: [client('c1', { profile: { tier: 'gold' }, holdings: [{ symbol: 'A' }] })], accounts: [] as Row[] }
    const first = setup({ tables })
    await first.agent.connect()
    await first.agent.cycle()
    expect([first.ids('PROFILE'), first.ids('HOLDINGS')]).toEqual([['CLIENT/c1/profile'], ['CLIENT/c1/holdings/#0']])
    // The same engine, a config that renames both nested objects.
    const renamedConfig = parseAgentConfig(
      CONFIG.replace('          name: keep', "          name: keep\n          profile: { as: membership }\n          holdings: { as: positions }"),
      env
    )
    const agent = new RushDBAgent({ engine: first.engine, config: renamedConfig, driverFor: () => memoryDriver(tables), log: () => undefined })
    await agent.connect()
    await agent.cycle()
    expect([first.ids('MEMBERSHIP'), first.ids('POSITIONS')]).toEqual([['CLIENT/c1/profile'], ['CLIENT/c1/holdings/#0']])
    expect([first.ids('PROFILE'), first.ids('HOLDINGS')]).toEqual([[], []])
  })

  it('refuses a root id that reads as the id of a nested record, so the cleanup never takes a root for a child', async () => {
    const { agent, requests } = setup({ tables: { clients: [], accounts: [{ _id: 'CLIENT/c1/holdings/#0', clientId: 'c1' }] } })
    await agent.connect()
    await expect(agent.cycle()).rejects.toThrow('wealth.accounts: the id "CLIENT/c1/holdings/#0" reads as the id of a nested record of CLIENT')
    expect(requests.some((request) => request.operation.kind === 'ingest' && request.operation.ingest.label === 'ACCOUNT')).toBe(false)
  })

  it('splits the lookup and the delete so large pages stay within request limits', async () => {
    const { engine, store, requests } = setup()
    const roots = Array.from({ length: 250 }, (_, index) => `r${index}`)
    for (const root of roots) {
      for (let position = 0; position < 12; position++) {
        const id = `CLIENT/${root}/holdings/#${position}`
        store.set(`HOLDINGS\u0000${id}`, { id, label: 'HOLDINGS', properties: { external_id: id } })
      }
    }
    const documents = roots.map((root) => ({ external_id: root, HOLDINGS: [{ external_id: `CLIENT/${root}/holdings/#0` }] }))
    expect(await removeStaleChildren(engine, 'CLIENT', documents, new Set(['HOLDINGS']))).toBe(2750)
    expect(store.size).toBe(250)
    const lookups = requests.filter((request) => request.operation.kind === 'query')
    // 100 roots of 12 children are two pages of 1000.
    expect(lookups.map((request) => [request.operation.query.query.predicate.$or.length, request.operation.query.query.offset])).toEqual([
      [100, 0],
      [100, 1000],
      [100, 0],
      [100, 1000],
      [50, 0]
    ])
    const deletes = requests.filter((request) => request.operation.kind === 'mutate')
    expect(deletes.map((request) => request.operation.mutation.query.predicate.external_id.$in.length)).toEqual([500, 500, 500, 500, 500, 250])
  })
})

describe('engine client', () => {
  it('sends no tenant to a single-tenant engine and reads the short unauthorized body', async () => {
    const fetch = createMockFetch([{ method: 'POST', path: '/protocol/v1/execute', status: 401, body: { error: 'unauthorized' } }])
    const engine = new EngineClient('http://127.0.0.1:3000/', 'local-token', undefined, { fetch, sleep: noSleep })
    await expect(engine.buildInfo()).rejects.toMatchObject({ status: 401, code: 'unauthorized' })
    expect(fetch.calls[0].headers['x-rushdb-tenant']).toBeUndefined()
    expect(fetch.calls[0].body).toEqual({ protocolVersion: 1, operation: { kind: 'describe', describe: { kind: 'buildInfo' } } })
  })
})

describe('ingest chunks', () => {
  it('bounds requests by count and by bytes; one large document goes alone', () => {
    const small = Array.from({ length: 1201 }, (_, index) => ({ i: index }))
    expect([...ingestChunks(small)].map((chunk) => chunk.length)).toEqual([500, 500, 201])
    const large = [{ x: 'a'.repeat(300) }, { x: 'b'.repeat(300) }, { x: 'c'.repeat(900) }, { x: 'd' }]
    expect([...ingestChunks(large, 500, 700)].map((chunk) => chunk.length)).toEqual([2, 1, 1])
  })
})

describe('engine target ids', () => {
  const config = parseAgentConfig(CONFIG, env)
  const source = config.sources[0]
  const [clientStream, accountStream] = source.streams

  it('scopes child ids by the root label, so two streams with the same ids never share a child', () => {
    const advisorStream = { ...clientStream, name: 'advisors', label: 'ADVISOR', fields: undefined }
    const row = { _id: 7, contact: { city: 'Springfield' } }
    const client = engineDocument(source, { ...clientStream, fields: undefined }, row) as any
    const advisor = engineDocument(source, advisorStream, row) as any
    expect(client.CONTACT.external_id).toBe('CLIENT/7/contact')
    expect(advisor.CONTACT.external_id).toBe('ADVISOR/7/contact')
  })

  it('encodes a compound _id whole, so documents differing in any field stay apart', () => {
    const key = (region: string) => (engineDocument(source, clientStream, { _id: { id: 1, region }, name: 'x' }) as any).external_id
    expect(key('eu')).toBe('{"id":{"$numberLong":"1"},"region":"eu"}')
    expect(key('us')).not.toBe(key('eu'))
  })

  it('refuses ids outside the key encoding, naming the field and the type', () => {
    const refused = (id: unknown) => () => engineDocument(source, clientStream, { _id: id, name: 'x' })
    expect(refused(1.5)).toThrow(
      'wealth.clients: the id _id holds a double value, which is outside the key encoding (ObjectId, string, int32/int64, UUID, or a document of these)'
    )
    expect(refused(new Date(0))).toThrow(/the id _id holds a date value/)
    expect(refused(true)).toThrow(/the id _id holds a boolean value/)
    expect(refused(Decimal128.fromString('1.10'))).toThrow(/the id _id holds a Decimal128 value/)
    expect(() => engineDocument(source, accountStream, { _id: 'a1', clientId: new Date(0) })).toThrow(/the relation field clientId holds a date value/)
  })

  it('stops the run on a refused id, before sending that page', async () => {
    const requests: any[] = []
    const fetch = createMockFetch([{ method: 'POST', path: '/protocol/v1/execute', respond: ({ body }) => (requests.push(body), { body: { protocolVersion: 1, response: { kind: 'ingested', count: 1, relationships: 0 } } }) }])
    const engine = new EngineClient('http://127.0.0.1:3000', 'local-token', 'crm-data', { fetch, sleep: noSleep })
    const agent = new RushDBAgent({ engine, config, driverFor: () => memoryDriver({ clients: [{ _id: true, name: 'x' }], accounts: [] }), log: () => undefined })
    await agent.connect()
    await expect(agent.cycle()).rejects.toThrow(/the id _id holds a boolean value/)
    expect(requests).toEqual([])
  })

  it('links every reference of an array field', () => {
    const document = engineDocument(source, accountStream, { _id: 'a9', clientId: ['c1', new ObjectId('65f0a1b2c3d4e5f601234567'), null] }) as any
    expect(document.client_id).toEqual(['c1', '65f0a1b2c3d4e5f601234567'])
  })
})

describe('engine target doctrine of the id', () => {
  const emailKeyed = (rule: string, extra = '') =>
    CONFIG.replace('        collection: clients\n', `        collection: clients\n        id: email\n${extra}`).replace('          name: keep', `          name: keep\n          email: ${rule}`)

  it('sends a hashed id as the keyed hash of the encoded id, never in the clear', () => {
    const config = parseAgentConfig(emailKeyed('hash').replace('        relations:', '        fields: { clientId: hash }\n        relations:'), env)
    const [stream, accountStream] = config.sources[0].streams
    const document = engineDocument(config.sources[0], stream, { email: 'avery@example.test', name: 'Avery', contact: { city: 'x' } }, 'demo-hash-key-0123456789') as any
    const hashed = hashPiiValue('avery@example.test', 'demo-hash-key-0123456789')
    expect(document.external_id).toBe(hashed)
    expect(document.CONTACT.external_id).toBe(`CLIENT/${hashed}/contact`)
    expect(JSON.stringify(document)).not.toContain('avery@')
    // A reference to it is hashed the same way, so the link still joins.
    const account = engineDocument(config.sources[0], accountStream, { _id: 'a1', clientId: 'avery@example.test' }, 'demo-hash-key-0123456789') as any
    expect(account.client_id).toBe(hashed)
  })

  it('hashes ids exactly, so ids that differ only in case stay two records, while hashed personal fields stay normalized', () => {
    const config = parseAgentConfig(emailKeyed('hash').replace('        relations:', '        fields: { clientId: hash }\n        relations:'), env)
    const [stream, accountStream] = config.sources[0].streams
    const key = 'demo-hash-key-0123456789'
    const id = (email: string) => (engineDocument(config.sources[0], stream, { email, name: 'x' }, key) as any).external_id
    expect(id('aB3x@example.test')).not.toBe(id('Ab3X@example.test'))
    expect(id('aB3x@example.test')).toBe(hashKey('aB3x@example.test', key))
    expect((engineDocument(config.sources[0], accountStream, { _id: 'a1', clientId: 'aB3x@example.test' }, key) as any).client_id).toBe(id('aB3x@example.test'))
    // contact.email is an ordinary hashed field: compared without case.
    const email = (value: string) => (engineDocument(config.sources[0], stream, { email: 'k', contact: { email: value } }, key) as any).CONTACT.email
    expect(email('Avery@Example.test ')).toBe(email('avery@example.test'))
  })

  it('refuses a relation field that looks personal and has no rule, instead of dropping it silently', () => {
    const personal = CONFIG.replace('field: clientId', 'field: clientEmail')
    expect(() => parseAgentConfig(personal, env)).toThrow(
      'wealth.accounts: relation field clientEmail looks like personal data and would be dropped, so the link would match nothing; set fields: { clientEmail: hash } (or keep)'
    )
    expect(() => parseAgentConfig(personal.replace('        relations:', '        fields: { clientEmail: keep }\n        relations:'), env)).not.toThrow()
  })

  it('refuses drop on the id, a personal-looking id without a rule, and hash rules without a hashKey', () => {
    expect(() => parseAgentConfig(emailKeyed('drop'), env)).toThrow('wealth.clients: the id email is sent as external_id and cannot be dropped; hash it, or keep it')
    expect(() => parseAgentConfig(CONFIG.replace('        collection: clients\n', '        collection: clients\n        id: email\n'), env)).toThrow(
      /the id email looks like personal data and is sent as external_id/
    )
    expect(() => parseAgentConfig(emailKeyed('keep'), env)).not.toThrow()
    expect(() => parseAgentConfig(CONFIG.replace('  hashKey: demo-hash-key-0123456789\n', ''), env)).toThrow(/hash rules, but rushdb.hashKey is not set/)
  })

  it('needs a relation field hashed exactly when its target id is', () => {
    expect(() => parseAgentConfig(emailKeyed('hash'), env)).toThrow(/relation field clientId must be hashed exactly when the id of wealth.clients is/)
    const both = emailKeyed('hash').replace('        relations:', '        fields: { clientId: hash }\n        relations:')
    expect(() => parseAgentConfig(both, env)).not.toThrow()
  })
})

describe('engine target over http', () => {
  const at = (url: string, hosts = '') => CONFIG.replace('http://127.0.0.1:3000', url).replace('  allowInsecure: true', `  allowInsecure: true${hosts}`)

  it('reaches loopback and listed hosts only', () => {
    for (const url of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
      expect(() => parseAgentConfig(at(url), env)).not.toThrow()
    }
    expect(() => parseAgentConfig(at('http://rushdb:3000'), env)).toThrow('rushdb.url: http:// reaches only loopback or a host listed in rushdb.allowInsecureHosts; rushdb needs https://')
    expect(() => parseAgentConfig(at('http://rushdb:3000', '\n  allowInsecureHosts: [rushdb]'), env)).not.toThrow()
    expect(() => parseAgentConfig(at('https://rushdb.example.com').replace('  allowInsecure: true\n', ''), env)).not.toThrow()
  })
})
