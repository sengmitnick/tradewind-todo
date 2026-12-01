export function storageKey(workflowAgentId, accountId) {
  return 'tradewind.todo.v1/' + encodeURIComponent(workflowAgentId) + '/' + encodeURIComponent(accountId)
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
