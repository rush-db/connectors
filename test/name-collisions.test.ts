import { describe, expect, it } from 'vitest'

import { parseAgentConfig, RushDBAgent } from '../src/agent'

import type { AgentConfig, Row, SourceDriver } from '../src/agent'

const ENGINE = `rushdb: { target: engine, url: http://127.0.0.1:3000, token: local-token, allowInsecure: true }`
const PLATFORM = `rushdb: { url: https://rushdb.example.com, token: rag_x_secretsecretsecretsecret }`

const configOf = (rushdb: string, fields = '', relations = '') =>
  parseAgentConfig(
    `
${rushdb}
sources:
  - name: crm
    type: mongodb
    url: mongodb://reader@mongo.internal:27017/crm
    streams:
      - name: clients
        label: CLIENT
        collection: clients
${fields ? `        fields: ${fields}\n` : ''}${relations ? `        relations: ${relations}\n` : ''}      - { name: advisors, label: ADVISOR, collection: advisors }
`,
    {}
  )

const driver: SourceDriver = { connect: async () => 'memory', close: async () => undefined, sample: async () => [], page: async () => [] }

function agentOf(config: AgentConfig) {
  const logs: string[] = []
  const agent = new RushDBAgent({ config, driverFor: () => driver, log: (message) => logs.push(message) })
  const [source] = config.sources
  const [clients] = source.streams
  const engine = (rows: Row[]) => agent.engineDocuments(source, clients, rows).documents as any[]
  const platform = (rows: Row[]) => agent.prepare(source, clients, rows, { mode: 'auto' }, 'project-key').records
  return { agent, logs, engine, platform }
}

describe('fields: renames', () => {
  it('splits { as } and { as, rule } from the rules, on both targets', () => {
    const engine = configOf(ENGINE, `{ accountID: { as: account_ref }, 'contact.Email': { as: email_work, rule: keep }, name: keep }`).sources[0].streams[0]
    expect(engine.renames).toEqual({ accountID: 'account_ref', 'contact.Email': 'email_work' })
    expect(engine.fields).toEqual({ 'contact.Email': 'keep', name: 'keep' })
    const platform = configOf(PLATFORM, `{ accountID: { as: account_ref } }`).sources[0].streams[0]
    expect([platform.renames, platform.fields]).toEqual([{ accountID: 'account_ref' }, undefined])
  })

  it('keeps refusing rules on the platform target, with or without a rename', () => {
    for (const fields of [`{ name: keep }`, `{ accountID: { as: account_ref, rule: hash } }`]) {
      expect(() => configOf(PLATFORM, fields)).toThrow('crm.clients: fields is for the engine target; with RushDB the field doctrine is reviewed there')
    }
  })

  it('refuses a name RushDB would not keep as it is', () => {
    for (const name of ['"Account Ref"', 'accountRef', '"2fa"', '""']) {
      expect(() => configOf(ENGINE, `{ accountID: { as: ${name} } }`)).toThrow(/as must be a property name/)
    }
  })

  it('refuses a name rushdb-sync or RushDB writes itself, at any depth', () => {
    for (const [path, name] of [['accountID', 'external_id'], ['profile.code', 'external_id'], ['syncedOn', 'synced_at'], ['isDeleted', 'deleted'], ['removedAt', 'deleted_at']]) {
      expect(() => configOf(ENGINE, `{ ${JSON.stringify(path)}: { as: ${name} } }`)).toThrow(
        `crm.clients: fields renames ${path} to ${name}, which rushdb-sync and RushDB write themselves; choose another name`
      )
    }
    expect(() => configOf(PLATFORM, `{ accountID: { as: external_id } }`)).toThrow(/write themselves/)
  })

  it('refuses renaming the id or a relation field, and two paths to one name', () => {
    expect(() => configOf(ENGINE, `{ _id: { as: key } }`)).toThrow('crm.clients: _id is the id or a relation field and keeps its name')
    expect(() => configOf(ENGINE, `{ advisorId: { as: advisor } }`, `[{ type: ADVISED_BY, target: crm.advisors, field: advisorId }]`)).toThrow(
      'crm.clients: advisorId is the id or a relation field and keeps its name'
    )
    expect(() => configOf(ENGINE, `{ 'a.accountID': { as: ref }, 'a.account_id': { as: ref } }`)).toThrow(
      'crm.clients: fields renames both a.accountID and a.account_id to ref; give them different names'
    )
    // The same name under different parents is two properties of two records.
    expect(() => configOf(ENGINE, `{ 'a.accountID': { as: ref }, 'b.accountID': { as: ref } }`)).not.toThrow()
  })
})

describe('name collisions', () => {
  const rows: Row[] = [
    { _id: 'c1', accountID: 'A-1', account_id: 'B-1', profile: { riskScore: '1', risk_score: '2' } },
    { _id: 'c2', accountID: 'A-2', account_id: 'B-2' }
  ]

  it('engine target: warns once per stream, naming both source paths, and keeps the current names', () => {
    const { engine, logs } = agentOf(configOf(ENGINE))
    const [first] = engine(rows)
    engine(rows)
    expect(logs).toEqual([
      'crm.clients: accountID and account_id both become the property account_id, so a record keeps only one of the values; set fields: { "account_id": { as: <name> } } to keep both',
      'crm.clients: profile.riskScore and profile.risk_score both become the property risk_score, so a record keeps only one of the values; set fields: { "profile.risk_score": { as: <name> } } to keep both'
    ])
    expect(first.account_id).toBe('B-1')
    expect(first.PROFILE.risk_score).toBe('2')
  })

  it('engine target: a rename keeps both, in a child record too', () => {
    const { engine, logs } = agentOf(configOf(ENGINE, `{ accountID: { as: account_ref }, 'profile.riskScore': { as: risk_legacy } }`))
    const [first] = engine(rows)
    expect(logs).toEqual([])
    expect(first).toMatchObject({ account_ref: 'A-1', account_id: 'B-1', PROFILE: { risk_legacy: '1', risk_score: '2' } })
  })

  it('platform target: warns the same way for flattened names, and a rename keeps both', () => {
    const warned = agentOf(configOf(PLATFORM))
    const [record] = warned.platform([{ _id: 'c1', contactCity: 'X', contact: { city: 'Y' } }])
    expect(warned.logs).toEqual([
      'crm.clients: contactCity and contact.city both become the property contact_city, so a record keeps only one of the values; set fields: { "contact.city": { as: <name> } } to keep both'
    ])
    expect(record.properties.contact_city).toBe('Y')
    const renamed = agentOf(configOf(PLATFORM, `{ 'contact.city': { as: town } }`))
    const [both] = renamed.platform([{ _id: 'c1', contactCity: 'X', contact: { city: 'Y' } }])
    expect(renamed.logs).toEqual([])
    // A nested rename names the key at its level; flattening still prefixes it.
    expect(both.properties).toMatchObject({ contact_city: 'X', contact_town: 'Y' })
  })

  it('stops with a config error naming both paths when a rename lands on a name another path has', () => {
    const engine = agentOf(configOf(ENGINE, `{ accountID: { as: account_id } }`))
    expect(() => engine.engine(rows)).toThrow('crm.clients: accountID is renamed in fields but still becomes the property account_id, as account_id does; choose another name')
    const platform = agentOf(configOf(PLATFORM, `{ 'contact.city': { as: city } }`))
    expect(() => platform.platform([{ _id: 'c1', contactCity: 'X', contact: { city: 'Y' } }])).toThrow(
      'crm.clients: contact.city is renamed in fields but still becomes the property contact_city, as contactCity does; choose another name'
    )
  })

  it('warns about keys with no ASCII letter or digit, as properties and as child labels, and a rename names them', () => {
    const { engine, logs } = agentOf(configOf(ENGINE))
    const [document] = engine([{ _id: 'c1', 名前: 'Avery', 住所: { 市: 'X' } }])
    expect(logs).toEqual([
      'crm.clients: 名前 has no ASCII letter or digit and becomes the property value, as every such key does; set fields: { "名前": { as: <name> } }',
      'crm.clients: 住所 has no ASCII letter or digit and becomes the property value, as every such key does; set fields: { "住所": { as: <name> } }',
      'crm.clients: 住所.市 has no ASCII letter or digit and becomes the property value, as every such key does; set fields: { "住所.市": { as: <name> } }'
    ])
    expect(document).toMatchObject({ value: 'Avery', VALUE: { value: 'X' } })
    const renamed = agentOf(configOf(ENGINE, `{ 名前: { as: full_name }, 住所: { as: address_book }, 住所.市: { as: city } }`))
    expect(renamed.engine([{ _id: 'c1', 名前: 'Avery', 住所: { 市: 'X' } }])[0]).toMatchObject({ full_name: 'Avery', ADDRESS_BOOK: { city: 'X' } })
    expect(renamed.logs).toEqual([])
  })

  it('logs the active renames once per stream at startup', async () => {
    const { agent, logs } = agentOf(configOf(ENGINE, `{ accountID: { as: account_ref }, 'contact.zipCode': { as: zip_legacy } }`))
    await agent.connect()
    expect(logs).toEqual(['crm.clients: renames accountID → account_ref, contact.zipCode → zip_legacy'])
  })

  it('maps with renames wherever rows are mapped for RushDB: batches, dry-run and the field report', () => {
    const config = configOf(PLATFORM, `{ accountID: { as: account_ref } }`)
    const { agent } = agentOf(config)
    const [mapped] = agent.mapRows(config.sources[0], config.sources[0].streams[0], [{ _id: 'c1', accountID: 'A-1', account_id: 'B-1' }])
    expect(mapped?.properties).toMatchObject({ account_ref: 'A-1', account_id: 'B-1' })
  })

  it('keeps the reference when another field collides with a relation field, and suggests renaming the other one', () => {
    for (const row of [
      { _id: 'c1', advisorId: 'a1', advisor_id: 'note' },
      { _id: 'c1', advisor_id: 'note', advisorId: 'a1' }
    ]) {
      const { engine, logs } = agentOf(configOf(ENGINE, '', `[{ type: ADVISED_BY, target: crm.advisors, field: advisorId }]`))
      expect(engine([row])[0].advisor_id).toBe('a1')
      const other = Object.keys(row)[1] === 'advisorId' ? ['advisorId', 'advisor_id'] : ['advisor_id', 'advisorId']
      expect(logs).toEqual([
        `crm.clients: ${other[0]} and ${other[1]} both become the property advisor_id, so a record keeps only advisorId, which links are built from; set fields: { "advisor_id": { as: <name> } } to keep both`
      ])
    }
    // The default target keeps the reference too.
    const platform = agentOf(configOf(PLATFORM, '', `[{ type: ADVISED_BY, target: crm.advisors, field: advisorId }]`))
    expect(platform.platform([{ _id: 'c1', advisorId: 'a1', advisor_id: 'note' }])[0].properties.advisor_id).toBe('a1')
    // And the suggested rename resolves it.
    const renamed = agentOf(configOf(ENGINE, `{ advisor_id: { as: advisor_note } }`, `[{ type: ADVISED_BY, target: crm.advisors, field: advisorId }]`))
    expect(renamed.engine([{ _id: 'c1', advisorId: 'a1', advisor_id: 'note' }])[0]).toMatchObject({ advisor_id: 'a1', advisor_note: 'note' })
  })
})
