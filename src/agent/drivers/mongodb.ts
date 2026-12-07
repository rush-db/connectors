import { importDriver, selectedColumns, type Position, type PositionType, type Row, type SourceDriver } from './driver'

import type { AgentSourceConfig, AgentStreamConfig } from '../config'

/** MongoDB: keyset over (cursor, _id) with an index on them recommended. */
export function mongodbDriver(source: AgentSourceConfig, options: { load?: () => Promise<any> } = {}): SourceDriver {
  let mongodb: any
  let client: any
  let db: any
  // A position is JSON: give ObjectIds, UUIDs and dates their type back, or `$gt` matches nothing.
  const restore = (value: unknown, type: PositionType | undefined) =>
    value === undefined || value === null ? value
    : type === 'objectId' ? new mongodb.ObjectId(String(value))
    : type === 'uuid' ? new mongodb.UUID(String(value))
    : type === 'date' ? new Date(String(value))
    : type === 'long' ? mongodb.Long.fromString(String(value))
    : type === 'decimal128' ? mongodb.Decimal128.fromString(String(value))
    : type === 'timestamp' ? mongodb.Timestamp.fromString(String(value), 10)
    : type === 'document' ? mongodb.BSON.EJSON.parse(String(value), { relaxed: false })
    : value
  const projection = (stream: AgentStreamConfig) => {
    const columns = selectedColumns(stream)
    return columns ? Object.fromEntries(columns.map((column) => [column, 1])) : undefined
  }
  return {
    async connect() {
      mongodb = await (options.load ?? (() => importDriver<any>('mongodb')))()
      mongodb = mongodb.MongoClient ? mongodb : (mongodb.default ?? mongodb)
      client = new mongodb.MongoClient(source.url, { readPreference: 'secondaryPreferred' })
      await client.connect()
      db = client.db(source.database)
      const info = await db.admin().command({ buildInfo: 1 }).catch(() => ({}))
      return `mongodb ${info.version ?? ''}`.trim()
    },
    encodePosition(value: unknown) {
      const ctor = value && typeof value === 'object' ? (value as object).constructor?.name : undefined
      if (ctor === 'Timestamp') {
        // Unsigned: (t << 32) + i, so t past 2^31 keeps its order.
        return { value: String(value), type: 'timestamp' as const }
      }
      if (ctor === 'Object') {
        // A compound _id: canonical Extended JSON keeps its field order and the types inside.
        return { value: mongodb.BSON.EJSON.stringify(value, { relaxed: false }), type: 'document' as const }
      }
      return undefined
    },
    async page(stream: AgentStreamConfig, position: Position, limit: number): Promise<Row[]> {
      const id = stream.id === 'id' ? '_id' : stream.id
      const after = { cursor: restore(position.cursor, position.cursorType), id: restore(position.id, position.idType) }
      const filter: Record<string, unknown>[] = [stream.filter ?? {}]
      let sort: Record<string, 1>
      if (stream.cursor) {
        if (after.cursor !== undefined && after.cursor !== null) {
          filter.push(
            after.id !== undefined && after.id !== null ?
              { $or: [{ [stream.cursor]: { $gt: after.cursor } }, { [stream.cursor]: after.cursor, [id]: { $gt: after.id } }] }
            : { [stream.cursor]: { $gte: after.cursor } }
          )
        }
        sort = { [stream.cursor]: 1, [id]: 1 }
      } else {
        if (after.id !== undefined && after.id !== null) {
          filter.push({ [id]: { $gt: after.id } })
        }
        sort = { [id]: 1 }
      }
      return db
        .collection(stream.collection)
        .find({ $and: filter }, { projection: projection(stream) })
        .sort(sort)
        .limit(limit)
        .toArray()
    },
    async sample(stream: AgentStreamConfig, limit: number): Promise<Row[]> {
      return db.collection(stream.collection).find(stream.filter ?? {}, { projection: projection(stream) }).limit(limit).toArray()
    },
    async close() {
      await client?.close()
    }
  }
}
