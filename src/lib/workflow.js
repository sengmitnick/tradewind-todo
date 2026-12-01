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

export function invokeTool(api, botId, op, payload) {
  const question = op === 'probe' ? '查询' : JSON.stringify({ op, ...payload })
  return new Promise((resolve, reject) => {
    const stream = api.agent.invokeAgentApi({ body: {
      agent_id: botId,
      conversation_id: crypto.randomUUID().replace(/-/g, ''),
      question,
    } })
    if (!stream) { reject(new Error('workflow_disconnected')); return }
    let content = ''
    let snapshot = null
    let output = null
    let done = false
    let endTimer
    const timer = setTimeout(() => finish(null, 'workflow_timeout'), 20000)
    function finish(value, error) {
      if (done) return
      done = true
      clearTimeout(timer)
      // Ink rejects an undefined handle when the final frame arrives immediately.
      if (endTimer != null) clearTimeout(endTimer)
      try { stream.close() } catch {}
      if (error) reject(new Error(error))
      else resolve(value)
    }
    function tryFinish() {
      for (const candidate of [content, snapshot, output]) {
        const reply = parseReply(candidate, op, payload)
        if (!reply) continue
        if (reply.error) {
          finish(null, typeof reply.error === 'string' ? reply.error : reply.error.code || 'workflow_error')
          return
        }
        finish(reply)
        return
      }
    }
    stream.onmessage = event => {
      if (done) return
      let data
      try { data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data } catch {}
      const message = data?.message
      if (message && (!data.step || data.step === 'content')) {
        if (typeof message.content === 'string') content += message.content
        else if (message.content) snapshot = message.content
        if (message.final_answer) snapshot = message.final_answer
      }
      if (message?.metadata?.output) output = message.metadata.output
      if (event.type === 'error') { finish(null, 'workflow_error'); return }
      const end = (event.type === 'end' || event.type === 'done') &&
        !(data?.step === 'action' && data?.status !== 'finish')
      if (end || endTimer || data?.status === 'finish') tryFinish()
      if (end && !done && !endTimer) endTimer = setTimeout(() => finish(null, 'workflow_empty_reply'), 1500)
    }
    stream.onerror = () => { if (!endTimer) finish(null, 'workflow_disconnected') }
  })
}

// Older demo workflows use an exact-text selector whose default branch schedules a notification.
// Check their read branch before sending a structured command to the configured workflow.
export function createWorkflowInvoker(api, botId, current) {
  let ready
  return async (op, payload) => {
    if (!current()) throw Error('page_hidden')
    if (!ready) ready = invokeTool(api, botId, 'probe', {})
    await ready
    if (!current()) throw Error('page_hidden')
    return invokeTool(api, botId, op, payload)
  }
}
