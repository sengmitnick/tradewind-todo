// Local identifiers correlate a session or a retry; they are never authentication credentials.
export function newLocalId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '')
    }
  } catch {}
  const random = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  return (Date.now().toString(36) + random).slice(0, 32)
}

const pluginErrors = new Set([
  'account_mismatch', 'cannot_cancel', 'reminder_not_found', 'monthly_quota_exceeded', 'idempotency_conflict',
  'invalid_content', 'invalid_account_id', 'invalid_send_at', 'invalid_request_id', 'invalid_cursor', 'invalid_limit',
  'invalid_workflow_input', 'subscription_revoked', 'unknown_operation', 'invalid_input', 'request_id_required',
])
const operations = new Set(['probe', 'prepare', 'schedule', 'list', 'cancel'])
const frameTypes = new Set(['data', 'inProgress', 'end', 'done', 'error'])

function hostError(value, fallback) {
  const message = typeof value === 'string' ? value : value?.message || ''
  if (/未在智能体中勾选\s*Rokid\s*账号信息/i.test(message)) return 'workflow_account_info_disabled'
  if (/未发布|未上架|not (yet )?published|unpublished/i.test(message)) return 'workflow_unpublished'
  if (/不可见|智能体不存在|agent not found|not visible/i.test(message)) return 'workflow_not_visible'
  if (/未授权|未登录|无权限|票据失效|unauthori[sz]ed|forbidden|permission denied/i.test(message)) return 'workflow_auth_required'
  if (/未连接|连接中断|网络异常|disconnected|network error/i.test(message)) return 'workflow_disconnected'
  return fallback
}

// The workflow's End node returns text with a marker and serialized tool output.
function parseReply(candidate, op, payload) {
  let value = candidate
  for (let depth = 0; depth < 5; depth++) {
    if (typeof value === 'string') {
      try { value = JSON.parse(value.trim().replace(/^TRADEWIND_RESULT\s*/, '')) }
      catch { return null }
    }
    if (!value || typeof value !== 'object') return null
    if (value.error) return value
    switch (op) {
      case 'probe':
        if (value.protocol === 'tradewind-reminders-v1') return value
        break
      case 'prepare':
        if (typeof value.requestId === 'string' && value.requestId && !value.ticket) return value
        break
      case 'schedule':
        if (value.requestId === payload.requestId && typeof value.id === 'string' && value.id) return value
        break
      case 'list':
        if (Array.isArray(value.items) && typeof value.nextCursor === 'string') return value
        break
      case 'cancel':
        if (value.id === payload.id && value.status === 'cancelled') return value
        break
    }
    value = value.output ?? value.reply ?? value.response_json ?? value.data
  }
  return null
}

export function invokeTool(api, botId, op, payload, conversationId = newLocalId()) {
  const question = op === 'probe' ? '查询' : JSON.stringify({ op, ...payload })
  return new Promise((resolve, reject) => {
    let stream
    let content = ''
    let snapshot = null
    let output = null
    let done = false
    let endTimer
    let frames = 0
    let lastFrame = 'open'
    const timer = setTimeout(() => finish(null, 'workflow_timeout'), 20000)
    function finish(value, error) {
      if (done) return
      done = true
      clearTimeout(timer)
      // Ink rejects an undefined handle when the final frame arrives immediately.
      if (endTimer != null) clearTimeout(endTimer)
      try { stream?.close?.() } catch {}
      if (error) {
        console.warn('[信风提醒] workflow ' + (operations.has(op) ? op : 'unknown') +
          ' ' + error + ' frames=' + frames + ' last=' + lastFrame)
        reject(new Error(error))
      }
      else resolve(value)
    }
    if (typeof api?.agent?.invokeAgentApi !== 'function') { finish(null, 'workflow_unavailable'); return }
    try {
      stream = api.agent.invokeAgentApi({ body: { agent_id: botId, conversation_id: conversationId, question } })
    } catch (error) { finish(null, hostError(error, 'workflow_disconnected')); return }
    if (!stream || typeof stream !== 'object') { finish(null, 'workflow_disconnected'); return }
    function tryFinish() {
      for (const candidate of [content, snapshot, output]) {
        const reply = parseReply(candidate, op, payload)
        if (!reply) continue
        if (reply.error) {
          const code = typeof reply.error === 'string' ? reply.error : reply.error.code
          finish(null, pluginErrors.has(code) ? code : 'workflow_error')
          return
        }
        finish(reply)
        return
      }
    }
    stream.onmessage = event => {
      if (done) return
      frames++
      lastFrame = frameTypes.has(event?.type) ? event.type : 'other'
      let data
      try { data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data } catch {}
      const message = data?.message
      if (event.type === 'error' || data?.event === 'error') {
        const detail = [data?.error_msg, data?.final_answer, data?.answer, data?.answer_stream, message?.content]
          .map(value => typeof value === 'string' ? value : value?.message).join('\n')
        finish(null, hostError(detail, 'workflow_error'))
        return
      }
      if (message && (!data.step || data.step === 'content')) {
        if (typeof message.content === 'string') content += message.content
        else if (message.content) snapshot = message.content
        if (message.final_answer) snapshot = message.final_answer
      }
      if (data && data.step !== 'thought') {
        const meta = message?.metadata
        for (const candidate of [data.output, data.data?.output, meta?.output, meta?.response_json, meta?.data]) {
          const match = parseReply(candidate, op, payload)
          if (match) { output = match; break }
        }
      }
      const end = (event.type === 'end' || event.type === 'done') &&
        !(data?.step === 'action' && data?.status !== 'finish')
      if (end || endTimer != null || data?.status === 'finish') tryFinish()
      if (end && !done && endTimer == null) endTimer = setTimeout(() => finish(null, 'workflow_empty_reply'), 1500)
    }
    stream.onerror = event => { if (endTimer == null) finish(null, hostError(event, 'workflow_disconnected')) }
  })
}

// Older demo workflows use an exact-text selector whose default branch schedules a notification.
// Check their read branch before sending a structured command to the configured workflow.
export function createWorkflowInvoker(api, botId, current, conversationId = newLocalId()) {
  let ready
  return async (op, payload) => {
    if (!current()) throw Error('page_hidden')
    if (!ready) ready = invokeTool(api, botId, 'probe', {}, conversationId)
    await ready
    if (!current()) throw Error('page_hidden')
    return invokeTool(api, botId, op, payload, conversationId)
  }
}
