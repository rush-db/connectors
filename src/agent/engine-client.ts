import { AGENT_VERSION } from './version'

/** An engine error: its stable `code` (`invalid_request`, `unauthorized`, …) and whether a retry may succeed. */
export class EngineApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryable = false
  ) {
    super(message)
    this.name = 'EngineApiError'
  }
}

export type IngestOptions = {
  mergeBy?: string[]
  mergeStrategy?: 'append' | 'rewrite'
  relationshipType?: string
  relationshipTypes?: Record<string, string>
  suggestTypes?: boolean
}

export type IngestResult = { kind: 'ingested'; count: number; relationships: number }

export type LinkCommand = {
  relationType: string
  source: { label: string; property?: string; predicate?: Record<string, unknown> }
  target: { label: string; property?: string; predicate?: Record<string, unknown> }
  direction?: 'out' | 'in'
}

export type MutationResult = { kind: 'mutation'; affected: number; skippedExisting?: number }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A standalone RushDB engine over Protocol v1 (`POST /protocol/v1/execute`). */
export class EngineClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly tenant?: string,
    private readonly options: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; maxRetries?: number } = {}
  ) {}

  async execute<T>(operation: Record<string, unknown>): Promise<T> {
    const fetchImpl = this.options.fetch ?? fetch
    const wait = this.options.sleep ?? sleep
    const maxRetries = this.options.maxRetries ?? 6
    const url = `${this.baseUrl.replace(/\/+$/, '')}/protocol/v1/execute`
    const body = JSON.stringify({ protocolVersion: 1, ...(this.tenant ? { context: { scope: this.tenant } } : {}), operation })
    for (let attempt = 0; ; attempt++) {
      let response: Response
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.token}`,
            ...(this.tenant ? { 'X-RushDB-Tenant': this.tenant } : {}),
            'User-Agent': `rushdb-sync/${AGENT_VERSION}`
          },
          body,
          redirect: 'error'
        })
      } catch (error) {
        if (attempt < maxRetries) {
          await wait(Math.min(60_000, 1000 * 2 ** attempt))
          continue
        }
        throw new EngineApiError(`RushDB is unreachable: ${(error as Error).message}`, 0)
      }
      const text = await response.text()
      let data: any = undefined
      try {
        data = text ? JSON.parse(text) : undefined
      } catch {
        data = text
      }
      if (response.ok) {
        return data?.response as T
      }
      // `{"error":"unauthorized"}` on a failed credential check, the full envelope otherwise.
      const error = typeof data?.error === 'object' ? data.error : { code: typeof data?.error === 'string' ? data.error : undefined }
      const retryable = error.retryable === true || ((response.status === 502 || response.status === 504) && error.retryable === undefined)
      if (retryable && attempt < maxRetries) {
        await wait(Math.min(60_000, 1000 * 2 ** attempt))
        continue
      }
      const message = error.message ?? error.code ?? (typeof data === 'string' && data ? data : `HTTP ${response.status}`)
      throw new EngineApiError(`RushDB engine: ${message}`, response.status, error.code, retryable)
    }
  }

  buildInfo() {
    return this.execute<{ kind: 'buildInfo'; build: { engine: string; version: string; protocolVersion: number } }>({
      kind: 'describe',
      describe: { kind: 'buildInfo' }
    })
  }

  ingest(label: string, documents: Array<Record<string, unknown>>, options: IngestOptions) {
    return this.execute<IngestResult>({ kind: 'ingest', ingest: { kind: 'documents', label, documents, options } })
  }

  /** Link records of two labels whose join properties hold the same value; existing edges are skipped. */
  link(command: LinkCommand) {
    return this.execute<MutationResult>({ kind: 'mutate', mutation: { kind: 'linkRecords', command } })
  }
}
