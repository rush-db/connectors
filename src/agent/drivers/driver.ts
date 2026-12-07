import type { AgentSourceConfig, AgentStreamConfig } from '../config'

export type Row = Record<string, unknown>

/**
 * Where a stream's last page ended: the cursor value and the id of its last
 * row. Positions are stored as JSON, so each value carries its type
 * (`cursorType`, `idType`) and the driver restores what JSON loses: MongoDB
 * compares values of one type only, so `{_id: {$gt: "<hex>"}}` never
 * matches an ObjectId. A MongoDB position without types was written before
 * they existed and is read from the start again.
 */
export type Position = { cursor?: unknown; id?: unknown; cursorType?: PositionType; idType?: PositionType }

export type PositionType = 'string' | 'number' | 'boolean' | 'date' | 'objectId' | 'uuid' | 'long' | 'decimal128' | 'timestamp' | 'document'

/** The type a position records for a value (before it is made JSON). */
export function positionType(value: unknown): PositionType | undefined {
  if (value instanceof Date) {
    return 'date'
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return typeof value as PositionType
  }
  if (typeof value === 'bigint') {
    return 'long'
  }
  switch (value && typeof value === 'object' ? (value as object).constructor?.name : undefined) {
    case 'ObjectId':
      return 'objectId'
    case 'UUID':
      return 'uuid'
    case 'Long':
      return 'long'
    case 'Decimal128':
      return 'decimal128'
    default:
      return undefined
  }
}

/** A position saved before positions recorded their types. */
export const isUntypedPosition = (position: Position) =>
  (position.id !== undefined && position.id !== null && !position.idType) ||
  (position.cursor !== undefined && position.cursor !== null && !position.cursorType)

export interface SourceDriver {
  /** Connects and returns a version string (for `check` and heartbeats). */
  connect(): Promise<string>
  /** The next rows after `after`, ordered by (cursor, id) or by id. */
  page(stream: AgentStreamConfig, after: Position, limit: number): Promise<Row[]>
  /** A value the common position types cannot keep, as this driver stores it (MongoDB: Timestamp, document ids). */
  encodePosition?(value: unknown): { value: unknown; type: PositionType } | undefined
  /** A few rows for the field review (read locally, never sent). */
  sample(stream: AgentStreamConfig, limit: number): Promise<Row[]>
  close(): Promise<void>
}

export type DriverFactory = (source: AgentSourceConfig) => SourceDriver

/** Optional peer dependencies: only the drivers a config uses must be installed. */
export async function importDriver<T = any>(name: string): Promise<T> {
  try {
    // A real dynamic import, also from the CommonJS build.
    const load = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<any>
    const module = await load(name)
    return (module.default ?? module) as T
  } catch {
    throw new Error(`The ${name} package is needed for this source: npm install ${name} (the Docker image has every driver)`)
  }
}

/** Columns a stream selects: the configured ones plus id, cursor, relation and deletion columns. */
export function selectedColumns(stream: AgentStreamConfig): string[] | undefined {
  if (!stream.columns?.length) {
    return undefined
  }
  return [
    ...new Set([
      ...stream.columns,
      stream.id,
      ...(stream.cursor ? [stream.cursor] : []),
      ...(stream.relations ?? []).map((relation) => relation.field),
      ...(stream.deleted ? [stream.deleted.column] : [])
    ])
  ]
}
