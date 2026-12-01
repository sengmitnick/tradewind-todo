export function storageKey(workflowAgentId, accountId) {
  return 'tradewind.todo.v1/' + encodeURIComponent(workflowAgentId) + '/' + encodeURIComponent(accountId)
}

// Ink pages can have separate JS contexts. App.globalData survives page navigation
// within one run without touching the glasses filesystem.
function newSessionStore() {
  return { sessions: Object.create(null), activeScope: '' }
}

let currentStore = newSessionStore()

export function reminderSession(workflowAgentId, accountId) {
  try {
    const data = typeof getApp === 'function' && getApp()?.globalData
    if (data) {
      if (!data.reminderStore) data.reminderStore = newSessionStore()
      currentStore = data.reminderStore || currentStore
    }
  } catch {
    // Some hosts temporarily have no App instance while opening a page.
  }
  const key = storageKey(workflowAgentId, accountId)
  const sessions = currentStore.sessions
  if (!sessions[key]) sessions[key] = { task: null, interaction: null }
  if (currentStore.activeScope !== key) {
    if (sessions[currentStore.activeScope]) sessions[currentStore.activeScope].interaction = null
    sessions[key].interaction = null
    currentStore.activeScope = key
  }
  return sessions[key]
}

// A v1 schedule may already have succeeded even if its reply never arrived.
export function hasPendingTicket(task) {
  return Boolean(task && !task.reminderId && 'ticket' in task)
}

export async function submitTask({ task, accountId, save, invoke }) {
  if (hasPendingTicket(task)) throw Error('legacy_reminder')
  let pending = task
  if (!pending.requestId) {
    const prepared = await invoke('prepare', { operationId: pending.operationId })
    if (!prepared?.requestId || prepared.ticket) throw Error('workflow_mismatch')
    pending = { ...task, requestId: prepared.requestId }
    save(pending)
  }
  const result = await invoke('schedule', {
    requestId: pending.requestId, accountId, content: pending.content, sendAt: pending.sendAt,
  })
  if (!result.id || result.requestId !== pending.requestId) throw Error('workflow_mismatch')
  const confirmed = { ...pending, reminderId: result.id }
  save(confirmed)
  return confirmed
}

export function absoluteTime(query) {
  if (!query?.sendAt) return ''
  const text = String(query.sendAt)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(text) || !Number.isFinite(Date.parse(text))) {
    throw Error('请提供包含时区的提醒时间')
  }
  return new Date(Date.parse(text)).toISOString()
}
