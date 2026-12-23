import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { HOUR, findOrphans, homeOf, isSessionLogPath, parseConfig, pickAttachmentDigests, warningBag } from './logic.js'

export const name = 'session-scrub'
export const inject = ['connection', 'webServer', 'sessionPersistence', 'sessionQuery', 'workspaceRegistry', 'agents', 'sessions']
const ROUTE = '/api/dsh-session-scrub'
const STATUS_ROUTE = '/api/dsh-session-scrub-status'
const PROBE = '/dsh-session-scrub-probe'
const VERSION = '1.4.0'

class Refusal extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function json(status, payload) {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } })
}

function inspect(root, path) {
  const parts = relative(root, path).split(sep)
  if (!isAbsolute(root) || parts.some(part => !part || part === '..' || isAbsolute(part))) throw new Error('Invalid local path')
  let current = root
  let stats
  for (const part of parts) {
    current = join(current, part)
    stats = lstatSync(current, { throwIfNoEntry: false })
    if (!stats) return undefined
    if (stats.isSymbolicLink()) throw new Error('Linked storage path')
  }
  return stats
}

function logIdentity(home, snapshot) {
  const { header, location } = snapshot
  if (location?.kind !== 'jsonl' || !isSessionLogPath(home, location.path) ||
      !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(header.id) || basename(dirname(location.path)) !== header.id) {
    throw new Refusal('storage-unsupported')
  }
  const stats = inspect(home, location.path)
  if (!stats?.isFile()) throw new Refusal('session-missing')
  return [header.id, location.path, snapshot.revision, stats.ino, stats.size, stats.mtimeMs]
}

function moveToRecovery(home, recovery, source) {
  const destination = join(recovery, relative(home, source))
  if (inspect(home, destination)) throw new Error('Recovery destination exists')
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
  renameSync(source, destination)
}

function workspaceMembers(home) {
  try {
    const file = join(home, 'storages', 'workspace.json')
    if (!inspect(home, file)?.isFile()) return null
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    const records = doc.tables?.workspaces
    const global = doc.global
    const ids = value => Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0)
    if (doc.unit?.name !== 'workspace' || doc.unit.version !== 2 || global?.initialized !== true || global.pendingMutation ||
        !records || typeof records !== 'object' || Array.isArray(records) || !ids(global.workspaceIds) ||
        !ids(global.archivedSessionIds) || !ids(global.pinnedSessionIds) ||
        global.workspaceIds.some(id => !Object.hasOwn(records, id))) return null
    const members = new Set([...global.archivedSessionIds, ...global.pinnedSessionIds])
    for (const record of Object.values(records)) {
      if (!ids(record?.sessionIds)) return null
      for (const id of record.sessionIds) members.add(id)
    }
    return members
  } catch {
    return null
  }
}

function protection(ctx, request, id) {
  if (request.currentSessionId === id || request.openIds?.includes(id)) return 'session-open'
  if (ctx.get('agents').get(id)?.status === 'running') return 'session-running'
  if (id !== request.sessionId && ctx.get('sessions').list().some(session => session.id === id)) return 'session-open'
}

function taskReferences(task) {
  return [...new Set([...(task.involvedSessionIds ?? []), task.target?.sessionId,
    task.lastDelivery?.targetSessionId, task.pendingDelivery?.targetSessionId].filter(Boolean))]
}

async function planScrub(ctx, request, config) {
  if (request.openIds !== undefined && !Array.isArray(request.openIds)) throw new Refusal('bad-request')
  const requested = request.sessionId
  if (typeof requested !== 'string' || !requested) throw new Refusal('bad-request')
  const snapshots = await ctx.sessionPersistence.list()
  const byId = new Map(snapshots.map(row => [row.header.id, row]))
  const target = byId.get(requested)
  if (!target) throw new Refusal('session-missing')
  if (!target.location?.path || byId.size !== snapshots.length) throw new Refusal('storage-unsupported')
  const home = homeOf(target.location.path)
  const warnings = warningBag()
  const schedule = ctx.get('schedule')
  let catalog = []
  if (schedule?.catalog) {
    try { catalog = await schedule.catalog() } catch { warnings.push('Schedule unavailable. Tasks retained.') }
  }
  const members = workspaceMembers(home)
  const selected = new Set([requested])
  const children = new Map()
  for (const row of snapshots) {
    const header = row.header
    if (header.origin !== 'subagent' || !header.parentSession) continue
    if (!children.has(header.parentSession)) children.set(header.parentSession, [])
    children.get(header.parentSession).push(header.id)
  }
  if (!members) warnings.push('Workspace membership unknown. Only the selected session will be moved.')
  const entries = []
  for (const id of selected) {
    const reason = protection(ctx, request, id)
    if (reason || (id !== requested && members?.has(id))) {
      if (id === requested) throw new Refusal(reason)
      warnings.push('Protected subagent retained: ' + id)
      continue
    }
    const row = byId.get(id)
    const identity = logIdentity(home, row)
    entries.push({ id, parent: row.header.parentSession, identity, row })
    if (members) for (const child of children.get(id) ?? []) selected.add(child)
  }
  const ids = new Set(entries.map(entry => entry.id))
  const tasks = catalog.filter(task => {
    const refs = taskReferences(task)
    return task.target?.kind === 'session' && ids.has(task.target.sessionId) && !task.executionActive && refs.every(id => ids.has(id))
  })
  const candidates = config.orphanSweep && members ? findOrphans(snapshots, members,
    new Set([...ctx.get('sessions').list().map(session => session.id), request.currentSessionId]),
    selected, config.orphanMinimumAgeHours * HOUR).filter(row => !protection(ctx, request, row.id)) : []
  const fingerprint = createHash('sha256').update(JSON.stringify([entries.map(({ identity, parent }) => [identity, parent]), tasks])).digest('hex')
  return { home, entries, warnings, tasks, candidates, fingerprint }
}

function deadlineFor(seconds) {
  const until = performance.now() + seconds * 1000
  function remaining() {
    const left = until - performance.now()
    if (left <= 0) throw new Error('Sweep timed out')
    return Math.min(left, 2147483647)
  }
  async function read(operation) {
    let timer
    try {
      const expired = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Sweep timed out')), remaining())
      })
      return await Promise.race([expired, operation()])
    } finally {
      clearTimeout(timer)
    }
  }
  return { remaining, read }
}

async function references(ctx, id, deadline, candidatesOnly = false) {
  const snapshot = await deadline.read(() => ctx.sessionQuery.readSession(id))
  if (!Array.isArray(snapshot?.events)) throw new Error('Session events unavailable')
  const digests = new Set()
  for (const event of snapshot.events) {
    deadline.remaining()
    if (!candidatesOnly) {
      for (const digest of pickAttachmentDigests(JSON.stringify(event))) digests.add(digest)
      continue
    }
    const pending = [event]
    while (pending.length) {
      deadline.remaining()
      const value = pending.pop()
      if (!value || typeof value !== 'object') continue
      if (typeof value.attachmentId === 'string' && /^sha256:[0-9a-f]{64}$/.test(value.attachmentId)) {
        digests.add(value.attachmentId.slice(7))
      }
      for (const child of Object.values(value)) if (child && typeof child === 'object') pending.push(child)
    }
  }
  deadline.remaining()
  return digests
}

async function inventory(ctx, home, deadline) {
  const rows = await deadline.read(() => ctx.sessionPersistence.list())
  const files = new Map()
  for (const row of rows) {
    deadline.remaining()
    const identity = logIdentity(home, row)
    files.set(identity[1], JSON.stringify(identity))
  }
  if (files.size !== rows.length) throw new Error('Duplicate session paths')
  const root = join(home, 'sessions')
  if (!inspect(home, root)?.isDirectory()) throw new Error('Session store unavailable')
  const pending = [root]
  const unseen = new Set(files.keys())
  while (pending.length) {
    deadline.remaining()
    const directory = pending.pop()
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      deadline.remaining()
      const path = join(directory, entry.name)
      if (entry.isDirectory() && relative(root, path).split(sep).length <= 2) pending.push(path)
      else if (!entry.isFile() || !unseen.delete(path)) throw new Error('Unlisted session artifact')
    }
  }
  if (unseen.size) throw new Error('Missing session artifact')
  return { rows, files }
}

async function sweepAttachments(ctx, home, recovery, config, job, candidates, deadline) {
  try {
    const before = await inventory(ctx, home, deadline)
    for (const row of before.rows) {
      for (const digest of await references(ctx, row.header.id, deadline)) {
        if (candidates.delete(digest)) job.kept++
      }
    }
    const after = await inventory(ctx, home, deadline)
    if (before.files.size !== after.files.size || [...before.files].some(([path, identity]) => after.files.get(path) !== identity)) {
      throw new Error('Session inventory changed')
    }
    deadline.remaining()
    const cutoff = job.startedAt - config.draftGraceMinutes * 60000
    for (const digest of candidates) {
      for (const area of ['objects', 'file-objects']) {
        deadline.remaining()
        const file = join(home, 'attachments', 'v1', area, digest.slice(0, 2), digest)
        const stats = inspect(home, file)
        if (!stats) continue
        if (!stats.isFile() || stats.mtimeMs >= cutoff) {
          job.kept++
          continue
        }
        try {
          moveToRecovery(home, recovery, file)
          job.released++
        } catch {
          job.failed++
        }
      }
    }
    if (job.released) {
      deadline.remaining()
      job.cache = 'failed'
      job.cache = inspect(home, join(home, 'cache', 'attachments', 'request-images')) ? 'shared' : 'absent'
    }
  } catch (error) {
    if (job.released && job.cache === 'skipped') job.cache = 'shared'
    job.error = error.message
  } finally {
    job.running = false
    job.finishedAt = Date.now()
  }
}

function cleanupDerived(ctx, home, id, warnings) {
  try {
    const cache = join(home, 'storages', 'session_projcache', 'sessions', id + '.json')
    if (inspect(home, cache)) unlinkSync(cache)
  } catch {
    warnings.push('Projection cache retained: ' + id)
  }
  try {
    const root = ctx.get('spillStore')?.root
    if (!root || !isAbsolute(root) || lstatSync(root).isSymbolicLink()) return
    const hash = createHash('sha256').update(id).digest('hex').slice(0, 12)
    const dir = join(root, 'session-' + hash)
    if (inspect(root, dir)?.isDirectory()) rmSync(dir, { recursive: true })
  } catch {
    warnings.push('Temporary files retained: ' + id)
  }
}

async function finishRemoval(ctx, id, warnings) {
  const registry = ctx.workspaceRegistry
  try {
    for (const workspace of registry.list()) await workspace.detachSession(id)
  } catch { warnings.push('Workspace cleanup failed: ' + id) }
  for (const method of ['unarchiveSession', 'unpinSession']) {
    try { await registry[method](id) } catch { warnings.push(method + ' failed: ' + id) }
  }
  try { ctx.emit('api-session/removed', id) } catch { warnings.push('Browser notification failed: ' + id) }
}

async function execute(ctx, request, plan, config, jobs, signal) {
  const { home, entries, tasks, warnings } = plan
  const runId = randomUUID()
  const recovery = join(home, 'scrub-recovery', runId)
  const job = { runId, startedAt: Date.now(), running: true, released: 0, failed: 0, kept: 0, cache: 'skipped', error: '' }
  const deadline = deadlineFor(config.sweepBudgetSeconds)
  const candidates = new Map()
  if (config.attachmentSweep) {
    try {
      for (const { id } of entries) candidates.set(id, await references(ctx, id, deadline, true))
    } catch (error) {
      job.error = error.message
    }
  }
  if (signal?.aborted) throw new Refusal('preview-changed')
  if (inspect(home, recovery)) throw new Refusal('preview-changed')
  mkdirSync(recovery, { recursive: true, mode: 0o700 })
  writeFileSync(join(recovery, 'plan.json'), JSON.stringify({
    entries: entries.map(({ id, row }) => ({ id, path: relative(home, dirname(row.location.path)) })), tasks,
  }), { mode: 0o600, flag: 'wx' })
  const removed = new Set()
  const deleted = []
  const deletedTasks = []
  const members = workspaceMembers(home)
  for (const { id, parent, identity, row } of entries) {
    try {
      if (id !== request.sessionId && (!removed.has(parent) || !members || members.has(id))) throw new Error('Protected or parent retained')
      if (protection(ctx, request, id) || JSON.stringify(logIdentity(home, row)) !== JSON.stringify(identity)) {
        throw new Error('Session changed or in use')
      }
      moveToRecovery(home, recovery, dirname(row.location.path))
    } catch (error) {
      warnings.push(id + ' retained: ' + error.message)
      continue
    }
    removed.add(id)
    deleted.push({ id, kind: id === request.sessionId ? 'session' : 'subagent', bytes: identity[4] })
    cleanupDerived(ctx, home, id, warnings)
  }
  for (const id of removed) await finishRemoval(ctx, id, warnings)
  for (const task of tasks) {
    if (!taskReferences(task).every(id => removed.has(id))) continue
    try {
      const latest = (await ctx.get('schedule').catalog()).find(candidate => candidate.id === task.id)
      if (!latest || JSON.stringify(latest) !== JSON.stringify(task)) throw new Error('Schedule changed')
      await ctx.get('schedule').edit({ id: task.id, action: 'delete' })
      deletedTasks.push({ id: task.id, title: task.title })
    } catch { warnings.push('Task cleanup failed: ' + task.id) }
  }
  const attachmentsDeferred = config.attachmentSweep && removed.size > 0
  if (attachmentsDeferred) {
    remember(jobs, runId, job)
    if (job.error) {
      job.running = false
      job.finishedAt = Date.now()
    } else {
      const digests = new Set()
      for (const id of removed) for (const digest of candidates.get(id)) digests.add(digest)
      setImmediate(() => void sweepAttachments(ctx, home, recovery, config, job, digests, deadline))
    }
  }
  return { deleted, deletedTasks, removedIds: [...removed], recovery, runId, attachmentsDeferred,
    partialFailure: removed.size !== entries.length || warnings.size > 0, warnings: warnings.list() }
}

function remember(records, key, value) {
  if (records.size >= 50) records.delete(records.keys().next().value)
  records.set(key, value)
}

export function apply(ctx, rawConfig) {
  const config = parseConfig(rawConfig)
  const previews = new Map()
  const jobs = new Map()
  let busy = false
  if (config.diagnostics) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: PROBE,
      handler: (request, response) => {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ version: VERSION, config }))
      },
    }), 'session-scrub: diagnostics')
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: STATUS_ROUTE, methods: ['GET'], requestBody: 'buffered',
    fetch: async request => {
      const runId = new URL(request.url, 'http://localhost').searchParams.get('runId')
      if (!runId) return json(200, { ok: true, version: VERSION })
      const job = jobs.get(runId)
      return job ? json(200, { ok: true, version: VERSION, ...job }) : json(404, { ok: false })
    },
  }), 'session-scrub: status')
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE, methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      const body = await request.json().catch(() => null)
      if (!body || typeof body.sessionId !== 'string') return json(400, { ok: false, error: { code: 'bad-request' } })
      if (busy || [...jobs.values()].some(job => job.running)) return json(409, { ok: false, error: { code: 'busy' } })
      busy = true
      try {
        const plan = await planScrub(ctx, body, config)
        if (body.preview === true) {
          const token = randomUUID()
          remember(previews, token, { fingerprint: plan.fingerprint, until: Date.now() + 120000 })
          return json(200, { ok: true, value: { token, ids: plan.entries.map(entry => entry.id),
            tasks: plan.tasks.map(task => task.title ? task.title + ' (' + task.id + ')' : task.id), candidates: plan.candidates.length, warnings: plan.warnings.list() } })
        }
        const preview = previews.get(body.token)
        previews.delete(body.token)
        if (!preview || preview.until <= Date.now() || preview.fingerprint !== plan.fingerprint) throw new Refusal('preview-changed')
        return json(200, { ok: true, value: await execute(ctx, body, plan, config, jobs, request.signal) })
      } catch (error) {
        if (error instanceof Refusal) return json(409, { ok: false, error: { code: error.code } })
        ctx.logger.warn('session-scrub: ' + error.message)
        return json(500, { ok: false, error: { code: 'internal' } })
      } finally {
        busy = false
      }
    },
  }), 'session-scrub: preview and confirm')
}
