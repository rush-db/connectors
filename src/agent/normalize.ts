/** Database values as JSON the graph can type: dates as ISO, big numbers safely, ids as strings. */
export function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64')
  }
  if (typeof value === 'object') {
    // MongoDB ObjectId, Decimal128 and similar wrappers.
    const ctor = (value as object).constructor?.name
    if (ctor === 'ObjectId' || ctor === 'Decimal128' || ctor === 'Long' || ctor === 'UUID') {
      return String(value)
    }
    if (Array.isArray(value)) {
      return value.map(normalizeValue)
    }
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, normalizeValue(item)]))
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)) {
    // ClickHouse and MySQL datetimes without a zone are UTC.
    return `${value.replace(' ', 'T')}Z`
  }
  return value
}
