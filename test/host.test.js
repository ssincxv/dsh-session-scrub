import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import { restore } from '../lib/restore.js'
import { apply } from '../lib/index.js'

function fixture(context, config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'scrub-test-'))
  context.after(() => rmSync(home, { recursive: true, force: true }))
  const routes = {}
  const rows = []
  const active = new Set()
  const notices = []
  const tasks = []
  const edited = []
  const services = {
    agents: { get: id => active.has(id) ? { status: 'running' } : undefined },
    sessions: { list: () => [] },
    schedule: { catalog: async () => tasks, edit: async task => edited.push(task.id) },
    spillStore: { root: join(home, 'spill') },
  }
  function write(path, content = 'sample') {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    return path
  }
  function session(id, parentSession) {
    const path = write(join(home, 'sessions', 'project', id, 'session.v4.jsonl'))
    const header = { id, createdAt: 1, ...(parentSession && { parentSession, origin: 'subagent' }) }
    rows.push({ header, location: { kind: 'jsonl', path } })
    return path
  }
  const registry = write(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 }, tables: { workspaces: {} },
    global: { initialized: true, workspaceIds: [], pinnedSessionIds: [], archivedSessionIds: [] },
  }))
  const target = session('root')
  const host = {
    effect: callback => callback(), get: key => services[key], emit: (event, id) => notices.push(id),
    logger: { warn: () => {} }, connection: { fetch: { register: route => { routes[route.methods[0]] = route.fetch } } },
    workspaceRegistry: { list: () => [], unpinSession: async () => {}, unarchiveSession: async () => {} },
    sessionPersistence: { list: async () => rows.filter(row => existsSync(row.location.path)) },
    sessionQuery: { readSession: async () => ({ events: [] }) },
  }
  apply(host, config)
  async function post(fields) {
    const response = await routes.POST({ json: async () => ({ sessionId: 'root', ...fields }) })
    return response.json()
  }
  async function confirm(fields) {
    const preview = await post({ ...fields, preview: true })
    assert.equal(preview.ok, true)
    const result = await post({ ...fields, token: preview.value.token })
    assert.equal(result.ok, true)
    return result.value
  }
  async function status(runId) {
    await tick()
    return (await routes.GET({ url: '/status?runId=' + runId })).json()
  }
  return { home, session, write, host, target, registry, notices, active, tasks, edited, post, confirm, status }
}

test('preview is mandatory, scoped and invalidated by a new child', async context => {
  const sample = fixture(context)
  assert.equal((await sample.post({})).error.code, 'preview-changed')
  const preview = await sample.post({ preview: true })
  const child = sample.session('child', 'root')
  assert.equal((await sample.post({ token: preview.value.token })).error.code, 'preview-changed')
  assert.ok(existsSync(sample.target) && existsSync(child))
})

test('old orphan setting only reports candidates and preserves open and running descendants', async context => {
  const sample = fixture(context, { orphanSweep: true })
  const other = sample.session('other')
  const open = sample.session('open', 'root')
  const active = sample.session('active', 'root')
  const nested = sample.session('nested', 'active')
  sample.active.add('active')
  const result = await sample.confirm({ currentSessionId: 'open' })
  assert.deepEqual(result.removedIds, ['root'])
  assert.ok([other, open, active, nested].every(path => existsSync(path)))
  assert.ok(existsSync(join(result.recovery, 'sessions', 'project', 'root', 'session.v4.jsonl')))
})

test('missing membership table prevents cascading even when orphan flag is set', async context => {
  const sample = fixture(context, { orphanSweep: true })
  sample.write(sample.registry, '{"tables":{}}')
  const child = sample.session('child', 'root')
  assert.deepEqual((await sample.confirm()).removedIds, ['root'])
  assert.ok(existsSync(child))
})

test('parent becoming busy protects all descendants, tasks and workspace notices', async context => {
  const sample = fixture(context)
  const grandchild = sample.session('grandchild', 'child')
  const child = sample.session('child', 'root')
  sample.tasks.push({ id: 'task', involvedSessionIds: ['root'] })
  const get = sample.host.get('agents').get
  let checks = 0
  sample.host.get('agents').get = id => id === 'root' && ++checks === 3 ? { status: 'running' } : get(id)
  const result = await sample.confirm()
  assert.deepEqual(result.removedIds, [])
  assert.ok(result.partialFailure && existsSync(child) && existsSync(grandchild))
  assert.deepEqual(sample.edited, [])
  assert.deepEqual(sample.notices, [])
})

test('cache failure keeps accurate log result, other spill roots and shared tasks', async context => {
  const sample = fixture(context)
  const hash = createHash('sha256').update('root').digest('hex').slice(0, 12)
  const foreign = sample.write(join(sample.home, 'dsh-spill-ABC123', 'session-' + hash, 'data'))
  const own = sample.write(join(sample.home, 'spill', 'session-' + hash, 'data'))
  mkdirSync(join(sample.home, 'storages', 'session_projcache', 'sessions', 'root.json'), { recursive: true })
  sample.tasks.push({ id: 'shared', involvedSessionIds: ['root', 'other'], target: { kind: 'session', sessionId: 'root' } },
    { id: 'owned', target: { kind: 'session', sessionId: 'root' } },
    { id: 'new', involvedSessionIds: ['root'], target: { kind: 'new' } })
  const result = await sample.confirm()
  assert.deepEqual(sample.edited, ['owned'])
  assert.deepEqual(sample.notices, ['root'])
  assert.ok(result.partialFailure && !existsSync(sample.target) && existsSync(foreign) && !existsSync(own))
})

const digest = 'a'.repeat(64)
function attachment(sample) {
  const file = sample.write(join(sample.home, 'attachments', 'v1', 'objects', 'aa', digest))
  utimesSync(file, 1, 1)
  sample.host.sessionQuery.readSession = async () => ({ events: [{ attachmentId: 'sha256:' + digest }] })
  return file
}

test('only exclusive candidates move, shared image cache and unrelated objects remain', async context => {
  const sample = fixture(context, { attachmentSweep: true })
  const file = attachment(sample)
  const other = sample.write(join(dirname(file), 'other'))
  utimesSync(other, 1, 1)
  const cache = sample.write(join(sample.home, 'cache', 'attachments', 'request-images', 'image'))
  const result = await sample.confirm()
  const status = await sample.status(result.runId)
  assert.equal(status.released, 1)
  assert.equal(status.cache, 'shared')
  assert.equal(readFileSync(join(result.recovery, 'attachments', 'v1', 'objects', 'aa', digest), 'utf8'), 'sample')
  assert.ok(!existsSync(file) && existsSync(other) && existsSync(cache))
  assert.equal((await sample.status('unknown')).ok, false)
  sample.write(sample.target, 'new session')
  assert.throws(() => restore(result.recovery), /overwrite/)
  assert.equal(readFileSync(sample.target, 'utf8'), 'new session')
  rmSync(dirname(sample.target), { recursive: true })
  assert.equal(restore(result.recovery), 2)
  assert.ok(existsSync(file) && existsSync(sample.target))
})

test('incomplete inventory or shared reference keeps attachment', async context => {
  const sample = fixture(context, { attachmentSweep: true })
  const file = attachment(sample)
  sample.session('other')
  const first = await sample.confirm()
  assert.equal((await sample.status(first.runId)).kept, 1)
  sample.write(join(sample.home, 'sessions', 'project', 'lost', 'session.v4.jsonl.zstd'))
  const second = await sample.confirm({ sessionId: 'other' })
  assert.match((await sample.status(second.runId)).error, /Unlisted/)
  assert.equal((await sample.status(first.runId)).error, '')
  assert.ok(existsSync(file))
})

test('timeout during reference scan leaves blobs intact', async context => {
  const sample = fixture(context, { attachmentSweep: true, sweepBudgetSeconds: 5 })
  const file = attachment(sample)
  sample.session('other')
  let clock = 0
  context.mock.method(performance, 'now', () => clock)
  const read = sample.host.sessionQuery.readSession
  sample.host.sessionQuery.readSession = id => {
    if (id === 'other') clock += 6000
    return read(id)
  }
  const report = await sample.confirm()
  assert.match((await sample.status(report.runId)).error, /timed out/)
  assert.ok(existsSync(file))
})

test('rename failure skips every descendant even with reversed input order', async context => {
  const sample = fixture(context)
  const grandchild = sample.session('grandchild', 'child')
  const child = sample.session('child', 'root')
  const filesystem = (await import('node:fs')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const original = filesystem.renameSync
  const mocked = context.mock.method(filesystem, 'renameSync', (source, destination) => {
    if (source === dirname(sample.target)) throw new Error('I/O failure')
    return original(source, destination)
  })
  syncBuiltinESMExports()
  try {
    const report = await sample.confirm()
    assert.deepEqual(report.removedIds, [])
    assert.match(report.warnings[0], /I\/O failure/)
    assert.ok(existsSync(child) && existsSync(grandchild))
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
})

test('a digest in plain text does not authorize moving a blob', async context => {
  const sample = fixture(context, { attachmentSweep: true })
  const file = attachment(sample)
  sample.host.sessionQuery.readSession = async () => ({ events: [{ text: 'sha256:' + digest }] })
  const report = await sample.confirm()
  assert.equal((await sample.status(report.runId)).cache, 'skipped')
  assert.ok(existsSync(file))
})

test('refuses open, running and non-JSONL targets before moving anything', async context => {
  const sample = fixture(context)
  assert.equal((await sample.post({ preview: true, openIds: ['root'] })).error.code, 'session-open')
  sample.active.add('root')
  assert.equal((await sample.post({ preview: true })).error.code, 'session-running')
  sample.active.clear()
  const [row] = await sample.host.sessionPersistence.list()
  row.location.kind = 'sqlite'
  assert.equal((await sample.post({ preview: true })).error.code, 'storage-unsupported')
  assert.ok(existsSync(sample.target))
})
