/**
 * Browser half of `dsh-session-scrub`.
 *
 * Adds one row to the Session context menu, a confirmation dialog on
 * `shell.overlay` that reports background reclaim progress, and the
 * browser-local cleanup the Host cannot reach (composer draft, right-sidebar
 * layout, manual sidebar order, current selection).
 */

const ROUTE = '/api/dsh-session-scrub'
const STATUS_ROUTE = '/api/dsh-session-scrub-status'
const NS = 'sessionScrub'

window.__ModuleLoader__.load({
  id: 'dsh-session-scrub-rc2',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const zh = {
      'menu.delete': '清理此会话…',
      'dialog.title': '清理会话',
      'dialog.titleDone': '清理结果',
      'dialog.confirm': '查看「{title}」的清理范围。预览不会修改数据。',
      'dialog.scope': '将移入本地恢复目录的会话 ID',
      'dialog.tasks': '将删除的专属定时任务',
      'dialog.orphans': '另有 {n} 个未登记会话，仅提示，全部保留。',
      'dialog.notice': '日志留在本机，可手动恢复。工作区登记、浏览器草稿和定时任务不会自动恢复。启用附件回收时，符合条件的附件也会移入恢复目录。',
      'action.preview': '预览范围',
      'action.cancel': '取消', 'action.delete': '确认清理', 'action.deleting': '处理中…', 'action.close': '关闭',
      'result.count': '已移走 {n} 个会话，删除 {tasks} 个定时任务。',
      'result.partial': '部分操作未完成，请检查下方提醒。',
      'result.recovery': '本地恢复目录',
      'result.pending': '正在核对附件引用…', 'result.unavailable': '无法获取本次回收状态。',
      'result.off': '未启动附件回收。',
      'result.stats': '附件已移走 {released} 个，保留 {kept} 个，失败 {failed} 个。',
      'result.error': '附件回收中止，原因为 {error}。',
      'cache.skipped': '没有移走附件，跳过图片缓存。', 'cache.shared': '图片缓存由多个会话共享，已保留。',
      'cache.absent': '没有图片缓存目录。', 'cache.failed': '无法检查图片缓存。',
      'err.busy': '另一次清理仍在执行，请稍后重试。', 'err.preview-changed': '预览已过期或范围发生变化，请重新预览。',
      'err.internal': '清理异常，请核对会话和恢复目录。',
      'err.session-running': '该会话正在运行，无法删除。',
      'err.session-open': '当前会话被打开，无法删除。',
      'err.session-missing': '该会话已经不存在（可能已被删除）。',
      'err.bad-request': '请求格式无效。',
      'err.home-unknown': '无法确定 DSH 主目录，删除中止。',
      'err.storage-unsupported': '无法确认该会话独立的 JSONL 日志，删除中止。',
      'err.network': '删除请求失败：{error}',
      'err.timeout': '删除请求超时（后台可能仍在继续）。',
      'err.unknown': '删除失败：{error}',
    }
    const en = {
      'menu.delete': 'Clean up this session…', 'dialog.title': 'Session cleanup', 'dialog.titleDone': 'Cleanup results',
      'dialog.confirm': 'Preview cleanup for “{title}”. Preview leaves data unchanged.',
      'dialog.scope': 'Session IDs to move to local recovery', 'dialog.tasks': 'Exclusive scheduled tasks to delete',
      'dialog.orphans': 'Keeping {n} additional unregistered sessions.',
      'dialog.notice': 'Logs remain on disk for manual recovery. Workspace entries, drafts and tasks are not restored automatically. If enabled, reclaim moves eligible attachments to recovery too.',
      'action.preview': 'Preview', 'action.cancel': 'Cancel', 'action.delete': 'Confirm cleanup', 'action.deleting': 'Working…', 'action.close': 'Close',
      'result.count': 'Moved {n} sessions and deleted {tasks} tasks.', 'result.partial': 'Some steps failed. Check warnings below.',
      'result.recovery': 'Local recovery directory', 'result.pending': 'Checking attachment references…',
      'result.unavailable': 'Status unavailable for this cleanup.', 'result.off': 'Attachment reclaim did not start.',
      'result.stats': 'Attachments moved {released}, retained {kept}, failed {failed}.',
      'result.error': 'Attachment reclaim stopped because of {error}.',
      'cache.skipped': 'No attachments moved. Cache check skipped.', 'cache.shared': 'Shared image cache retained.',
      'cache.absent': 'No image cache directory.', 'cache.failed': 'Image cache check failed.',
      'err.busy': 'Another cleanup is running. Try again later.', 'err.preview-changed': 'Preview expired or changed. Preview again.',
      'err.internal': 'Cleanup error. Check sessions and recovery directory.',
      'err.session-running': 'This session is running and cannot be deleted.',
      'err.session-open': 'This session is open in the conversation view.',
      'err.session-missing': 'This session no longer exists.',
      'err.bad-request': 'The request was malformed.',
      'err.home-unknown': 'Cannot resolve the harness home directory; nothing was deleted.',
      'err.storage-unsupported': 'Cannot identify a dedicated JSONL log for this session; nothing was deleted.',
      'err.network': 'Delete request failed: {error}',
      'err.timeout': 'Delete request timed out (the background work may still continue).',
      'err.unknown': 'Delete failed: {error}',
    }

    /** Replace `{name}` placeholders in one localized template. */
    function fmt(template, values = {}) {
      return template.replace(/\{(\w+)\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])))
    }

    // ── pending dialog state ───────────────────────────────────────────────
    let pending = null
    const listeners = new Set()
    const publish = () => {
      for (const listener of [...listeners]) listener()
    }
    const openDialog = (next) => {
      if (pending?.status === 'running') return
      pending = { status: 'idle', report: null, error: '', sweep: null, ...next }
      publish()
    }
    const patch = (fields) => {
      if (pending === null) return
      pending = { ...pending, ...fields }
      publish()
    }
    const settle = () => {
      if (pending?.status === 'running') return
      pending = null
      publish()
    }
    function usePending() {
      const [value, setValue] = React.useState(pending)
      React.useEffect(() => {
        const listener = () => setValue(pending)
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }, [])
      return value
    }

    // ── browser-local traces of one Session ────────────────────────────────
    /** Drop every string equal to the id from a persisted JSON value. */
    function scrub(value, id) {
      if (typeof value === 'string') return value === id ? undefined : value
      if (Array.isArray(value)) {
        return value
          .map((item) => scrub(item, id))
          .filter((item) => item !== undefined)
      }
      if (value !== null && typeof value === 'object') {
        const next = {}
        for (const [key, item] of Object.entries(value)) {
          if (key === id || item === id) continue
          const scrubbed = scrub(item, id)
          if (scrubbed !== undefined) next[key] = scrubbed
        }
        return next
      }
      return value
    }

    /** Remove the Session's draft, layout, order slot and selection. */
    function forgetLocal(id) {
      try {
        localStorage.removeItem(`dsh.conversation.${id}`)
        localStorage.removeItem(`dsh.sidebar-right.v1.${id}`)
        for (const key of ['dsh.workspace.view.v5', 'dsh.sessions.current']) {
          const raw = localStorage.getItem(key)
          if (raw === null) continue
          const next = scrub(JSON.parse(raw), id)
          if (next === undefined) localStorage.removeItem(key)
          else localStorage.setItem(key, JSON.stringify(next))
        }
      } catch {
        // Local storage is best effort: a browser that refuses it must not
        // block a Host-side deletion that already happened.
      }
    }

    /** The Session the main conversation view currently holds, if any. */
    function openSessionIds(ctx) {
      const byId = ctx.get('sessions').list.getSnapshot().byId
      return Object.values(byId).filter(session => session?.retainedBy?.mainView > 0).map(session => session.id)
    }

    // ── presentation ───────────────────────────────────────────────────────
    const backdrop = {
      position: 'fixed',
      inset: 0,
      zIndex: 2147483000,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'rgba(0,0,0,0.45)',
    }
    const card = {
      width: '400px',
      maxWidth: 'calc(100vw - 32px)',
      boxSizing: 'border-box',
      padding: '18px 18px 14px',
      borderRadius: '12px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-overlay)',
      color: 'var(--dsw-alias-label-primary)',
      boxShadow: '0 12px 40px rgba(0,0,0,0.35)',
      font: 'inherit',
      fontSize: '13px',
      lineHeight: 1.6,
    }
    const titleStyle = { fontSize: '14px', fontWeight: 600, marginBottom: '8px' }
    const bodyStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      whiteSpace: 'pre-wrap',
      maxHeight: '45vh',
      overflowY: 'auto',
      overflowWrap: 'anywhere',
    }
    const footerStyle = { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }
    const baseButton = {
      padding: '6px 14px',
      borderRadius: '8px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
      cursor: 'pointer',
    }
    const dangerButton = {
      ...baseButton,
      border: '1px solid transparent',
      background: 'var(--dsw-alias-state-error-primary)',
      color: '#fff',
    }

    function summary(t, report, sweep) {
      const lines = [fmt(t('result.count'), { n: report.removedIds.length, tasks: report.deletedTasks.length })]
      if (report.partialFailure) lines.push(t('result.partial'))
      lines.push(...report.warnings, t('result.recovery'), report.recovery)
      if (!report.attachmentsDeferred) lines.push(t('result.off'))
      else if (sweep?.unavailable) lines.push(t('result.unavailable'))
      else if (!sweep || sweep.running) lines.push(t('result.pending'))
      else {
        if (sweep.error) lines.push(fmt(t('result.error'), sweep))
        lines.push(fmt(t('result.stats'), sweep), t('cache.' + sweep.cache))
      }
      return lines.join('\n')
    }

    async function confirmScrub(t, target) {
      if (target !== pending || pending.status === 'running') return
      patch({ status: 'running', error: '' })
      const operation = pending
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 120000)
      try {
        const response = await fetch(ROUTE, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({ sessionId: target.sessionId, openIds: target.current(),
            preview: !target.plan, token: target.plan?.token }),
        })
        const payload = await response.json()
        if (pending !== operation) return
        if (!response.ok || !payload?.ok) {
          const code = payload?.error?.code ?? 'internal'
          patch({ status: 'idle', error: t('err.' + code) })
          return
        }
        const value = payload.value
        if (!target.plan) {
          if (!value.token || value.ids?.[0] !== target.sessionId) throw new Error('Invalid preview')
          patch({ status: 'idle', plan: value })
          return
        }
        for (const id of value.removedIds) forgetLocal(id)
        patch({ status: 'idle', report: value })
      } catch (error) {
        if (pending === operation) patch({ status: 'idle', error: controller.signal.aborted
          ? t('err.timeout') : fmt(t('err.network'), { error: error.message }) })
      } finally {
        clearTimeout(timer)
      }
    }

    function ScrubDialog({ t }) {
      const state = usePending()
      React.useEffect(() => {
        if (!state) return
        const onKey = event => {
          if (event.key === 'Escape') settle()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [state === null])
      const report = state?.report
      React.useEffect(() => {
        if (!report?.attachmentsDeferred || !report.runId) return
        let alive = true
        let timer
        let errors = 0
        async function tick() {
          try {
            const response = await fetch(STATUS_ROUTE + '?runId=' + encodeURIComponent(report.runId), {
              cache: 'no-store', signal: AbortSignal.timeout(10000),
            })
            const data = await response.json()
            if (!alive || pending?.report !== report) return
            if (!data.ok || data.runId !== report.runId) throw new Error('Unknown operation')
            errors = 0
            patch({ sweep: data })
            if (!data.running) return
          } catch {
            if (!alive || pending?.report !== report) return
            if (++errors >= 4) {
              patch({ sweep: { unavailable: true } })
              return
            }
          }
          timer = setTimeout(tick, 1200)
        }
        timer = setTimeout(tick, 300)
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [report])
      if (!state) return null
      const busy = state.status === 'running'
      const finished = !!state.report || !!state.error
      const plan = state.plan
      const message = state.error || (state.report ? summary(t, report, state.sweep) : plan
        ? [t('dialog.scope'), ...plan.ids, ...(plan.tasks.length ? [t('dialog.tasks'), ...plan.tasks] : []),
          ...(plan.candidates ? [fmt(t('dialog.orphans'), { n: plan.candidates })] : []), ...plan.warnings, t('dialog.notice')].join('\n')
        : fmt(t('dialog.confirm'), { title: state.displayTitle || state.sessionId }))
      return h(
        'div',
        {
          style: backdrop,
          onClick: () => {
            if (!busy) settle()
          },
        },
        h(
          'div',
          {
            style: card,
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('dialog.title'),
            onClick: (event) => {
              event.stopPropagation()
            },
          },
          h('div', { style: titleStyle }, state.report !== null ? t('dialog.titleDone') : t('dialog.title')),
          h('div', { style: bodyStyle }, message),
          h(
            'div',
            { style: footerStyle },
            h(
              'button',
              { type: 'button', style: baseButton, disabled: busy, onClick: settle },
              finished ? t('action.close') : t('action.cancel'),
            ),
            !finished
              ? h(
                  'button',
                  {
                    type: 'button',
                    style: dangerButton,
                    disabled: busy,
                    onClick: () => {
                      confirmScrub(t, state)
                    },
                  },
                  busy ? t('action.deleting') : plan ? t('action.delete') : t('action.preview'),
                )
              : null,
          ),
        ),
      )
    }

    /** Trash glyph for the context-menu row. */
    function TrashIcon({ size }) {
      const edge = typeof size === 'number' ? size : 16
      return h(
        'svg',
        {
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M9 7V5h6v2' }),
        h('path', { d: 'M6 7l1 13h10l1-13' }),
        h('path', { d: 'M10 11v6M14 11v6' }),
      )
    }

    return {
      inject: ['slots', 'contextMenus', 'sessions', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-scrub: browser dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('contextMenu.icon', () =>
          ctx.slots.register({ name: 'contextMenu.icon', key: 'dsh-session-scrub' }, TrashIcon),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'dsh-session-scrub-dialog', locale: NS }, ScrubDialog),
        )
        ctx.effect(
          () =>
            ctx.contextMenus.register({
              id: 'dsh-session-scrub',
              target: 'session',
              order: 900,
              observe: () => [ctx.locale],
              resolve: ({ sessionId, displayTitle }) => [
                {
                  id: 'scrub',
                  label: t('menu.delete'),
                  icon: { key: 'dsh-session-scrub' },
                  danger: true,
                  separatorBefore: true,
                  run: () => {
                    openDialog({ sessionId, displayTitle, current: () => openSessionIds(ctx) })
                  },
                },
              ],
            }),
          'session-scrub: context menu action',
        )
      },
    }
  },
})
