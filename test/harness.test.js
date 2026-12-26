import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { zstdCompressSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import manifest from '../package.json' with { type: 'json' }

const cli = process.env.SCRUB_TEST_CLI
const runtime = process.env.SCRUB_TEST_NODE || process.execPath

test('installed DSH protects an unrelated log and stops on damaged inventory', { skip: !cli, timeout: 60000 }, async context => {
  const home = mkdtempSync(join(tmpdir(), 'scrub-integration-'))
  let host, exited
  context.after(async () => {
    if (host?.exitCode === null) host.kill()
    if (exited) await exited
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  const env = { ...process.env, TEMP: home, TMP: home, TMPDIR: home, DSH_HOME: home }
  const args = [cli]
  if (runtime.endsWith('Harness.exe')) {
    env.ELECTRON_RUN_AS_NODE = '1'
    args.unshift('--expose-internals')
  }
  const archive = join(home, 'plugin.tgz')
  copyFileSync(process.env.SCRUB_TEST_PACKAGE, archive)
  const installed = spawnSync(runtime, [...args, 'plugin', '--profile', 'web', 'add', 'file:' + archive], { env, encoding: 'utf8', timeout: 25000 })
  assert.equal(installed.status, 0, installed.stderr)
  writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), '- id: dsh-session-scrub\n  config:\n    attachmentSweep: true\n')
  function log(id, broken = false) {
    const path = join(home, 'sessions', '_no-cwd', id, 'session.v4.jsonl.zstd')
    mkdirSync(dirname(path), { recursive: true })
    const header = { type: 'session', version: 4, id, createdAt: Date.now() - 172800000, isSeeded: false, delegationDepth: 0, agentPreset: 'chat' }
    writeFileSync(path, broken ? 'damaged' : zstdCompressSync(JSON.stringify(header) + '\n'))
    return path
  }
  const target = log('sample-target')
  const other = log('other')
  const damaged = log('broken', true)
  host = spawn(runtime, [...args, 'web', '--no-open', '--port', '0'], { env })
  exited = once(host, 'exit')
  host.stderr.resume()
  const [output] = await once(host.stdout, 'data', { signal: AbortSignal.timeout(20000) })
  const url = new URL(output.toString().match(/http:\/\/\S+/)[0])
  const login = await fetch(url, { redirect: 'manual' })
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  const headers = { cookie, origin: url.origin, 'content-type': 'application/json' }
  const route = url.origin + '/api/dsh-session-scrub'
  async function post(fields) {
    const response = await fetch(route, { headers, method: 'POST', body: JSON.stringify({ sessionId: 'sample-target', ...fields }) })
    const result = await response.text()
    assert.equal(response.status, 200, result)
    return JSON.parse(result).value
  }
  const preview = await post({ preview: true })
  assert.deepEqual(preview.ids, ['sample-target'])
  assert.ok(existsSync(target))
  const report = await post({ token: preview.token })
  assert.deepEqual(report.removedIds, ['sample-target'])
  assert.ok(!existsSync(target) && existsSync(other) && existsSync(damaged))
  assert.ok(existsSync(join(report.recovery, 'sessions', '_no-cwd', 'sample-target', 'session.v4.jsonl.zstd')))
  for (let attempt = 0; attempt < 50; attempt++) {
    const status = await (await fetch(route + '-status?runId=' + report.runId, { headers })).json()
    assert.equal(status.version, manifest.version)
    assert.equal(status.runId, report.runId)
    if (!status.running) {
      assert.match(status.error, /Unlisted session artifact/)
      return
    }
    await wait(100)
  }
  assert.fail('No terminal job status')
})
