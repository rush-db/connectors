import { Decimal128, Long, ObjectId, Timestamp, UUID } from 'mongodb'
import { describe, expect, it } from 'vitest'

import { AgentClient, parseAgentConfig, RushDBAgent } from '../src/agent'
import { mongodbDriver } from '../src/agent/drivers/mongodb'
import { createMockFetch, noSleep } from '../src/testing'

import type { Row } from '../src/agent'

/** Comparable form of a BSON value, or undefined: MongoDB compares values of one type only. */
function sortKey(value: unknown): [string, string | number | bigint] | undefined {
  if (value instanceof ObjectId) {
    return ['objectId', value.toHexString()]
  }
  if (value instanceof UUID) {
    return ['uuid', value.toHexString()]
  }
  if (value instanceof Date) {
    return ['date', value.getTime()]
  }
  // Numbers of every BSON type compare as one bracket.
  if (value instanceof Long) {
    return ['number', BigInt(value.toString())]
  }
  if (value instanceof Decimal128) {
    return ['number', Number(value.toString())]
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return [typeof value, value]
  }
  return undefined
}

function compare(a: unknown, b: unknown): number | undefined {
  const [left, right] = [sortKey(a), sortKey(b)]
  if (!left || !right || left[0] !== right[0]) {
    return undefined
  }
  return left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0
}

function matches(doc: Row, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$and') {
      return condition.every((part: Record<string, any>) => matches(doc, part))
    }
    if (key === '$or') {
      return condition.some((part: Record<string, any>) => matches(doc, part))
    }
    const operators = condition?.constructor === Object ? condition : { $eq: condition }
    return Object.entries(operators).every(([operator, operand]) => {
      const order = compare(doc[key], operand)
      return order !== undefined && (operator === '$gt' ? order > 0 : operator === '$gte' ? order >= 0 : order === 0)
    })
  })
}

/** The parts of the `mongodb` package the driver uses, over documents in memory. */
function fakeMongodb(documents: Row[]) {
  class MongoClient {
    connect = async () => undefined
    close = async () => undefined
    db = () => ({
      admin: () => ({ command: async () => ({ version: '8.0.0' }) }),
      collection: () => ({
        find: (filter: Record<string, any>) => {
          let sort: Record<string, 1> = {}
          let limit = Infinity
          const cursor = {
            sort: (by: Record<string, 1>) => ((sort = by), cursor),
            limit: (count: number) => ((limit = count), cursor),
            toArray: async () =>
              documents
                .filter((doc) => matches(doc, filter))
                .sort((a, b) => Object.keys(sort).reduce((order, key) => order || (compare(a[key], b[key]) ?? 0), 0))
                .slice(0, limit)
          }
          return cursor
        }
      })
    })
  }
  return { MongoClient, ObjectId, UUID, Long, Decimal128 }
}

const CONFIG = `
rushdb:
  url: https://rushdb.example.com
  token: rag_x_secretsecretsecretsecret
sources:
  - name: crm
    type: mongodb
    url: mongodb://reader@mongo.internal:27017/crm
    streams:
      - name: clients
        label: CLIENT
        collection: clients
        batchSize: 10
`

async function syncAll(documents: Row[], config = CONFIG, state: Record<string, unknown> | null = null) {
  const batches: any[] = []
  const logs: string[] = []
  const fetch = createMockFetch([
    {
      path: '/api/v1/agent',
      body: {
        data: {
          connection: { id: 'c', name: 'On-prem', paused: false },
          intervalMinutes: 15,
          syncRequested: false,
          hashKey: 'project-key',
          streams: [{ stream: 'crm.clients', label: 'CLIENT', enabled: true, deleteMode: 'soft', policy: { mode: 'auto' }, state }]
        }
      }
    },
    { method: 'POST', path: '/api/v1/agent/runs', body: { data: { runId: 'run-1', full: false } } },
    {
      method: 'POST',
      path: /\/runs\/run-1\/batches$/,
      respond: ({ body }) => (batches.push(body), { body: { data: { written: (body as any).records.length, deleted: 0, links: 0 } } })
    },
    { method: 'POST', path: /\/runs\/run-1\/finish$/, body: { data: { status: 'completed' } } }
  ])
  const parsed = parseAgentConfig(config, {})
  const agent = new RushDBAgent({
    client: new AgentClient(parsed.rushdb.url, parsed.rushdb.token, { fetch, sleep: noSleep }),
    config: parsed,
    driverFor: (source) => mongodbDriver(source, { load: async () => fakeMongodb(documents) }),
    log: (message) => logs.push(message)
  })
  await agent.connect()
  const report = await agent.cycle()
  return { report, batches, logs }
}

const hex = (index: number) => index.toString(16).padStart(24, '0')

describe('mongodb driver paging', () => {
  it('reads every page of a collection with ObjectId ids and no cursor', async () => {
    const documents = Array.from({ length: 25 }, (_, index) => ({ _id: ObjectId.createFromHexString(hex(index + 1)), name: `Client ${index}` }))
    const { report, batches } = await syncAll(documents)
    expect(report.streams['crm.clients']).toMatchObject({ sent: 25, written: 25 })
    expect(batches.map((batch) => batch.records.length)).toEqual([10, 10, 5])
    expect(new Set(batches.flatMap((batch) => batch.records.map((record: any) => record.externalId))).size).toBe(25)
    expect(batches[0].state).toEqual({ id: hex(10), idType: 'objectId' })
    expect(batches[2].state).toBeNull()
  })

  it('reads every page of a collection with UUID ids', async () => {
    const uuid = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
    const documents = Array.from({ length: 25 }, (_, index) => ({ _id: new UUID(uuid(index + 1)), name: `Client ${index}` }))
    const { batches } = await syncAll(documents)
    expect(batches.map((batch) => batch.records.length)).toEqual([10, 10, 5])
    expect(batches[0].records[0].externalId).toBe(uuid(1))
    expect(batches[0].state).toEqual({ id: uuid(10), idType: 'uuid' })
  })

  it('pages by a date cursor with ties, without skipping or repeating a row', async () => {
    const documents = Array.from({ length: 25 }, (_, index) => ({
      _id: ObjectId.createFromHexString(hex(index + 1)),
      updated_at: new Date(Date.UTC(2024, 0, 1 + Math.floor(index / 4)))
    }))
    const { batches } = await syncAll(documents, CONFIG.replace('batchSize: 10', 'batchSize: 10\n        cursor: updated_at'))
    expect(batches.map((batch) => batch.records.length)).toEqual([10, 10, 5])
    expect(new Set(batches.flatMap((batch) => batch.records.map((record: any) => record.externalId))).size).toBe(25)
    expect(batches[0].state).toEqual({ id: hex(10), idType: 'objectId', cursor: '2024-01-03T00:00:00.000Z', cursorType: 'date' })
  })

  it('reads every page of a collection with Long ids beyond 2^53', async () => {
    const first = 9007199254740993n
    const documents = Array.from({ length: 25 }, (_, index) => ({ _id: Long.fromBigInt(first + BigInt(index)) }))
    const { batches } = await syncAll(documents)
    expect(batches.map((batch) => batch.records.length)).toEqual([10, 10, 5])
    expect(batches[0].state).toEqual({ id: String(first + 9n), idType: 'long' })
  })

  it('reads every page of a collection with Decimal128 ids', async () => {
    const documents = Array.from({ length: 25 }, (_, index) => ({ _id: Decimal128.fromString(`${index + 1}.5`) }))
    const { batches } = await syncAll(documents)
    expect(batches.map((batch) => batch.records.length)).toEqual([10, 10, 5])
    expect(batches[0].state).toEqual({ id: '10.5', idType: 'decimal128' })
  })

  describe('a checkpoint saved before positions had types', () => {
    const documents = Array.from({ length: 25 }, (_, index) => ({
      _id: ObjectId.createFromHexString(hex(index + 1)),
      updated_at: new Date(Date.UTC(2024, 0, 1 + Math.floor(index / 4))),
      version: Math.floor(index / 4)
    }))
    const withCursor = (cursor: string) => CONFIG.replace('batchSize: 10', `batchSize: 10\n        cursor: ${cursor}`)

    it('reads a date-cursor stream from the start again, once, with a warning', async () => {
      const { report, batches, logs } = await syncAll(documents, withCursor('updated_at'), { id: hex(10), cursor: '2024-01-03T00:00:00.000Z' })
      expect(report.streams['crm.clients']).toMatchObject({ sent: 25, written: 25 })
      expect(logs).toEqual(['crm.clients: the saved position predates typed positions; reading the stream from the start once'])
      // The new checkpoint has types, so the next cycle resumes from it.
      expect(batches[0].state).toEqual({ id: hex(10), idType: 'objectId', cursor: '2024-01-03T00:00:00.000Z', cursorType: 'date' })
      const next = await syncAll(documents, withCursor('updated_at'), batches[0].state)
      expect(next.logs).toEqual([])
      expect(next.batches.flatMap((batch) => batch.records.map((record: any) => record.externalId))).toEqual(
        documents.slice(10).map((doc) => doc._id.toHexString())
      )
    })

    it('reads a numeric-cursor stream from the start again, so tied rows are not skipped', async () => {
      const { batches, logs } = await syncAll(documents, withCursor('version'), { id: hex(10), cursor: 2 })
      expect(logs).toHaveLength(1)
      expect(batches.flatMap((batch) => batch.records).length).toBe(25)
    })

    it('re-sends the same external ids, so the re-read updates records and creates none', async () => {
      const fresh = await syncAll(documents, withCursor('updated_at'))
      const reread = await syncAll(documents, withCursor('updated_at'), { id: hex(10), cursor: '2024-01-03T00:00:00.000Z' })
      const ids = (run: { batches: any[] }) => run.batches.flatMap((batch) => batch.records.map((record: any) => record.externalId))
      expect(ids(reread)).toEqual(ids(fresh))
      expect(new Set(ids(reread)).size).toBe(25)
    })
  })

  describe('a value a position cannot type', () => {
    it('fails the stream on a Timestamp cursor before sending anything, with an error naming it', async () => {
      const documents = Array.from({ length: 25 }, (_, index) => ({
        _id: ObjectId.createFromHexString(hex(index + 1)),
        ts: new Timestamp({ t: 1_700_000_000 + index, i: 1 })
      }))
      const { report, batches } = await syncAll(documents, CONFIG.replace('batchSize: 10', 'batchSize: 10\n        cursor: ts'))
      expect(batches).toEqual([])
      expect(report.streams['crm.clients'].error).toBe(
        'crm.clients: the cursor ts holds a Timestamp value, which rushdb-sync cannot page by. Use an id or cursor of type ObjectId, UUID, string, number, Long, Decimal128 or date.'
      )
    })

    it('fails the stream on a compound _id', async () => {
      const documents = Array.from({ length: 25 }, (_, index) => ({ _id: { firm: 'f1', seq: index } }))
      const { report, batches } = await syncAll(documents)
      expect(batches).toEqual([])
      expect(report.streams['crm.clients'].error).toMatch(/^crm\.clients: the id _id holds a document value/)
    })
  })
})
