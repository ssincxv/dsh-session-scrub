import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'

test('preview, Escape lock, fresh open IDs and operation-specific polling', async () => {
  let module, menu, dialog, keydown, dictionary, finish, timer
  const posts = []
  const byId = {}
  const window = {
    __ModuleLoader__: { load: value => { module = value } },
    addEventListener: (name, handler) => { keydown = handler }, removeEventListener() {},
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: initial => [initial, () => {}], useEffect: callback => callback(),
  }
  const fetch = async (url, options) => {
    if (options.method !== 'POST') {
      assert.equal(url, '/api/dsh-session-scrub-status?runId=job')
      return Response.json({ ok: true, runId: 'previous', released: 99 })
    }
    posts.push(JSON.parse(options.body))
    if (posts.length === 1) return Response.json({ ok: true, value: { token: 'proof', ids: ['root'], tasks: [], warnings: [] } })
    return new Promise(resolve => { finish = resolve })
  }
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window, fetch, AbortController, AbortSignal, clearTimeout,
    setTimeout: callback => { timer = callback },
  })
  module.factory(() => react).apply({
    get: () => ({ list: { getSnapshot: () => ({ byId }) } }),
    locale: { register: (namespace, languages) => { dictionary = languages.zh }, bind: () => key => dictionary[key] },
    slots: { inject: (name, callback) => callback(), register: (options, component) => {
      if (options.name === 'shell.overlay') dialog = component
    } },
    effect: callback => callback(), contextMenus: { register: options => { menu = options } },
  })
  const render = () => dialog({ t: key => dictionary[key] })?.children[0].children
  const click = () => render()[2].children[1].props.onClick()
  menu.resolve({ sessionId: 'root' })[0].run()
  click()
  await tick()
  assert.ok(posts[0].preview)
  assert.match(render()[1].children[0], /root/)
  byId.new = { id: 'new', retainedBy: { mainView: 1 } }
  click()
  keydown({ key: 'Escape' })
  assert.ok(render()[2].children[1].props.disabled)
  assert.deepEqual(posts[1].openIds, ['new'])
  assert.equal(posts[1].token, 'proof')
  finish(Response.json({ ok: true, value: { removedIds: ['root'], deletedTasks: [], warnings: [], recovery: 'backup', attachmentsDeferred: true, runId: 'job' } }))
  await tick()
  assert.match(render()[1].children[0], /backup/)
  await timer()
  assert.doesNotMatch(render()[1].children[0], /99/)
  keydown({ key: 'Escape' })
  assert.equal(render(), undefined)
})
