import { ObjectId, UUID } from 'mongodb'
import { describe, expect, it } from 'vitest'

import { AgentClient, parseAgentConfig, RushDBAgent } from '../src/agent'
import { mongodbDriver } from '../src/agent/drivers/mongodb'
import { createMockFetch, noSleep } from '../src/testing'

import type { Row } from '../src/agent'

/** Comparable form of a BSON value, or undefined: MongoDB compares values of one type only. */
function sortKey(value: unknown): [string, string | number] | undefined {
  if (value instanceof ObjectId) {
    return ['objectId', value.toHexString()]
  }
  if (value instanceof UUID) {
    return ['uuid', value.toHexString()]
  }
  if (value instanceof Date) {
    return ['date', value.getTime()]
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
  return { MongoClient, ObjectId, UUID }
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

async function syncAll(documents: Row[], config = CONFIG) {
  const batches: any[] = []
  const fetch = createMockFetch([
    {
      path: '/api/v1/agent',
      body: {
        data: {
          connection: { id: 'c', name: 'On-prem', paused: false },
          intervalMinutes: 15,
          syncRequested: false,
          hashKey: 'project-key',
          streams: [{ stream: 'crm.clients', label: 'CLIENT', enabled: true, deleteMode: 'soft', policy: { mode: 'auto' }, state: null }]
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
    log: () => undefined
  })
  await agent.connect()
  const report = await agent.cycle()
  return { report, batches }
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
})
