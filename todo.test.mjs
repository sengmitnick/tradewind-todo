import test from 'node:test'
import assert from 'node:assert/strict'
import { submitTask, storageKey } from './src/lib/todo.js'
import { invokeTool } from './src/lib/workflow.js'
import { listReminders, viewReminders, statusText, findReminders, cancelReminder } from './src/lib/reminders.js'

test('prepare and schedule recover independently without an account proof or duplicate submission', async () => {
  const draft = { operationId: 'local-task', content: '喝杯水', sendAt: '2026-12-06T06:01:00.000Z' }
  let stored = draft
  const save = value => { stored = structuredClone(value) }
  let prepares = 0
  const pushes = []
  async function invoke(op, input) {
    if (op === 'prepare') {
      assert.deepEqual(input, { operationId: draft.operationId })
      if (++prepares === 1) throw Error('lost prepare reply')
      return { requestId: 'issued-by-plugin' }
    }
    assert.equal(op, 'schedule')
    assert.equal(stored.requestId, 'issued-by-plugin')
    pushes.push(input)
    if (pushes.length === 1) throw Error('lost schedule reply')
    return { requestId: 'issued-by-plugin', id: 'notification-1', status: 'queued', sendAt: input.sendAt }
  }
  const run = () => submitTask({ task: stored, accountId: 'alice', save, invoke })
  await assert.rejects(run(), /lost prepare reply/)
  await assert.rejects(run(), /lost schedule reply/)
  await run()
  assert.equal(prepares, 2)
  assert.deepEqual(pushes[0], { requestId: 'issued-by-plugin', accountId: 'alice', content: draft.content, sendAt: draft.sendAt })
  assert.deepEqual(pushes[0], pushes[1])
  assert.equal(stored.reminderId, 'notification-1')
  assert.notEqual(storageKey('demo', 'alice'), storageKey('demo', 'bob'))
})

test('a persisted v1 ticket never results in a second reminder on upgrade', async () => {
  for (const ticket of ['previous-ticket', '']) {
    const task = { operationId: 'old-operation', requestId: 'v1-request', ticket, refreshAt: 0 }
    await assert.rejects(submitTask({ task, accountId: 'alice', invoke: assert.fail, save: assert.fail }), /legacy_reminder/)
  }
})

test('the demo reads fragmented workflow output, closes the stream and preserves plugin errors', async () => {
  let stream, closed, sent
  const api = { agent: { invokeAgentApi({ body }) {
    sent = JSON.parse(body.question)
    closed = false
    stream = { close() { closed = true } }
    return stream
  } } }
  function text(part) {
    stream.onmessage({ type: 'data', data: JSON.stringify({ step: 'content', message: { content: part } }) })
  }
  const first = invokeTool(api, 'workflow', 'prepare', { operationId: 'local-task' })
  assert.deepEqual(sent, { op: 'prepare', operationId: 'local-task' })
  const result = { requestId: 'rid' }
  const wrapped = JSON.stringify({ output: 'TRADEWIND_RESULT\n' + JSON.stringify(result) })
  stream.onmessage({ type: 'end' }) // Some devices emit an empty end before the answer.
  text(wrapped.slice(0, 12))
  text(wrapped.slice(12))
  assert.deepEqual(await first, result)
  assert.ok(closed)
  const second = invokeTool(api, 'workflow', 'schedule', { requestId: 'rid', accountId: 'alice', content: '换内容' })
  text('TRADEWIND_RESULT\n{"error":"idempotency_conflict"}')
  stream.onmessage({ type: 'end' })
  await assert.rejects(second, /idempotency_conflict/)
  assert.ok(closed)
})


const noon = '2026-12-06T12:00:00+08:00'
function record(id, time, status = 'queued', extra = {}) {
  return { id, requestId: 'r-' + id, accountId: 'alice', content: id, sendAt: time, status, canCancel: status === 'queued', ...extra }
}

test('the workflow accepts plugin list/cancel responses without requestId, including the empty list', async () => {
  let stream
  const api = { agent: { invokeAgentApi() { return (stream = { close() {} }) } } }
  for (const [op, input, reply] of [
    ['list', { accountId: 'alice' }, { items: [], nextCursor: '' }],
    ['cancel', { accountId: 'alice', id: 'a' }, { id: 'a', status: 'cancelled', sendAt: noon }],
  ]) {
    const pending = invokeTool(api, 'workflow', op, input)
    stream.onmessage({ type: 'data', data: { step: 'content', message: { content: 'TRADEWIND_RESULT\n' + JSON.stringify(reply) } } })
    stream.onmessage({ type: 'end' })
    assert.deepEqual(await pending, reply)
  }
})

test('list walks every page with the current recipient and rejects scope leakage or invalid pagination', async () => {
  const other = record('c', noon)
  const calls = []
  const list = () => listReminders({ accountId: 'alice', async invoke(op, input) {
    calls.push(input)
    assert.equal(op, 'list')
    return input.cursor === undefined
      ? { items: [record('a', noon)], nextCursor: 'opaque' }
      : { items: [record('a', noon), other], nextCursor: '' }
  } })
  assert.deepEqual((await list()).map(r => r.id), ['a', 'c'])
  assert.deepEqual(calls, [{ accountId: 'alice', limit: 50 }, { accountId: 'alice', limit: 50, cursor: 'opaque' }])
  other.accountId = 'bob'
  await assert.rejects(list(), /workflow_mismatch/)
  await assert.rejects(listReminders({ accountId: ' ', invoke: assert.fail }), /invalid_account_id/)
  await assert.rejects(listReminders({ accountId: 'alice', invoke: async () => ({ items: [], nextCursor: 'loop' }) }), /workflow_mismatch/)
  await assert.rejects(listReminders({ accountId: 'alice', invoke: async () => ({ requestId: 'wrong' }) }), /workflow_mismatch/)
})

test('views use scheduled time and delivery state; voice ordinals keep their place even when an item cannot be cancelled', () => {
  const data = [
    record('a', '2026-12-06T06:00:00Z', 'queued', { content: '给妹妹买杯子' }),
    record('b', '2026-12-06T01:00:00Z', 'sent', { content: '喝水' }),
    record('c', '2026-12-06T03:00:09Z', 'queued', { content: '喝水', canCancel: false }),
    record('d', '2026-12-06T07:00:00Z', 'cancelled'),
    record('e', '2026-12-06T03:00:00Z', 'sending', { content: '喝水' }),
  ]
  const now = Date.parse(noon)
  const view = name => viewReminders(data, name, { now }).map(r => r.id)
  assert.deepEqual(view('pending'), ['e', 'c', 'a'])
  assert.deepEqual(view('overdue'), ['c', 'e', 'b'])
  assert.deepEqual(view('history'), ['d', 'c', 'e', 'b'])
  assert.deepEqual(view('all'), ['b', 'e', 'c', 'a', 'd'])
  assert.equal(statusText(data[2], now), '到点待投递')
  const morning = viewReminders(data, 'pending', { now })
  assert.deepEqual(findReminders(morning, { index: 2 }).map(r => r.id), ['c'])
  assert.deepEqual(findReminders(morning, { index: 3, content: '喝水' }), [])
  assert.deepEqual(findReminders(morning, { index: 0 }), [])
  assert.deepEqual(findReminders(morning, { content: '喝水', sendAt: '2026-12-06T11:00:00+08:00' }).map(r => r.id), ['e', 'c'])
  const deviceLocal = [record('x', new Date(2026, 11, 7, 0, 1).toISOString()), record('y', new Date(2026, 11, 6, 23, 59).toISOString())]
  assert.deepEqual(viewReminders(deviceLocal, 'all', { day: '2026-12-06', now }).map(r => r.id), ['y'])
})

test('cancellation uses only the exact scoped row and requires the selected ID in the cancelled reply', async () => {
  const reminder = record('a', noon)
  const cancelled = { id: 'a', status: 'cancelled', sendAt: noon }
  const options = { accountId: 'alice', reminder, invoke: async (op, input) => {
    assert.equal(op, 'cancel')
    assert.deepEqual(input, { accountId: 'alice', id: 'a' })
    return cancelled
  } }
  assert.deepEqual(await cancelReminder(options), cancelled)
  await assert.rejects(cancelReminder({ ...options, accountId: 'bob', invoke: assert.fail }), /invalid_account_id/)
  await assert.rejects(cancelReminder({ ...options, reminder: { ...reminder, canCancel: false }, invoke: assert.fail }), /cannot_cancel/)
  await assert.rejects(cancelReminder({ ...options, invoke: async () => ({ ...cancelled, id: 'b' }) }), /workflow_mismatch/)
  await assert.rejects(cancelReminder({ ...options, invoke: async () => { throw Error('cannot_cancel') } }), /cannot_cancel/)
})

test('the capability check runs once before commands and hides a reply arriving after the page closes', async () => {
  const { createWorkflowInvoker } = await import('./src/lib/workflow.js')
  const questions = []
  let visible = true
  const api = { agent: { invokeAgentApi({ body }) {
    questions.push(body.question)
    const stream = { close() {} }
    queueMicrotask(() => {
      const reply = body.question === '查询' ? { protocol: 'tradewind-reminders-v1' } : { items: [], nextCursor: '' }
      stream.onmessage({ type: 'end', data: { message: { final_answer: { reply: 'TRADEWIND_RESULT\n' + JSON.stringify(reply) } } } })
    })
    return stream
  } } }
  const invoke = createWorkflowInvoker(api, 'configured-bot', () => visible)
  await invoke('list', { accountId: 'alice' })
  await invoke('list', { accountId: 'alice' })
  assert.equal(questions.filter(q => q === '查询').length, 1)
  const pending = createWorkflowInvoker(api, 'configured-bot', () => visible)('schedule', { content: '须在页面内提交' })
  visible = false
  await assert.rejects(pending, /page_hidden/)
  assert.equal(questions.length, 4)
  assert.equal(questions.at(-1), '查询')
})

test('the earlier workflow echo cannot authorize a structured command', async () => {
  const { createWorkflowInvoker } = await import('./src/lib/workflow.js')
  const questions = []
  const api = { agent: { invokeAgentApi({ body }) {
    questions.push(body.question)
    const stream = { close() {} }
    queueMicrotask(() => stream.onmessage({ type: 'end', data: { message: { content: '查询 当前用户' } } }))
    return stream
  } } }
  const invoke = createWorkflowInvoker(api, 'older-bot', () => true)
  await assert.rejects(invoke('cancel', { id: 'selected' }), /workflow_empty_reply/)
  assert.deepEqual(questions, ['查询'])
})


test('Ink finishes a terminal handshake without clearing an unallocated timer', async t => {
  const clear = globalThis.clearTimeout
  t.mock.method(globalThis, 'clearTimeout', handle => {
    assert.notEqual(handle, undefined)
    clear(handle)
  })
  let closed = false
  const stream = { close() { closed = true } }
  const api = { agent: { invokeAgentApi: () => stream } }
  const result = invokeTool(api, 'workflow', 'probe', {})
  stream.onmessage({ type: 'end', data: { step: 'content', status: 'finish',
    message: { content: JSON.stringify({ protocol: 'tradewind-reminders-v1' }) } } })
  assert.equal((await result).protocol, 'tradewind-reminders-v1')
  assert.equal(closed, true)
})

test('without Web Crypto the SDK still receives a probe and commands in the same session', async t => {
  const { createWorkflowInvoker, newLocalId } = await import('./src/lib/workflow.js')
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined })
  t.after(() => {
    if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto)
    else delete globalThis.crypto
  })
  const ids = []
  const api = { agent: { invokeAgentApi({ body }) {
    ids.push(body.conversation_id)
    const stream = { close() {} }
    queueMicrotask(() => {
      const reply = body.question === '查询' ? { protocol: 'tradewind-reminders-v1' } : { items: [], nextCursor: '' }
      stream.onmessage({ type: 'end', data: { message: { content: JSON.stringify(reply) } } })
    })
    return stream
  } } }
  const current = () => true
  const invoke = createWorkflowInvoker(api, 'test', current)
  await invoke('list', {})
  await invoke('list', {})
  assert.ok(ids[0])
  assert.deepEqual(ids.slice(0, 3), Array(3).fill(ids[0]))
  const reopenedSession = newLocalId()
  const next = createWorkflowInvoker(api, 'test', current, reopenedSession)
  await next('list', {})
  assert.notEqual(reopenedSession, ids[0])
  assert.deepEqual(ids.slice(3), [reopenedSession, reopenedSession])
})

test('alternative host workflow output retains a valid response before an empty terminal event', async () => {
  const result = { protocol: 'tradewind-reminders-v1' }
  const reply = 'TRADEWIND_RESULT\n' + JSON.stringify(result)
  for (const frame of [
    { output: reply }, { data: { output: reply } },
    { message: { metadata: { response_json: reply } } }, { message: { metadata: { data: { reply } } } },
  ]) {
    const stream = { close() {} }
    const pending = invokeTool({ agent: { invokeAgentApi: () => stream } }, 'test', 'probe', {})
    stream.onmessage({ type: 'inProgress', data: JSON.stringify({ ...frame, step: 'action', status: 'tool_call_finish' }) })
    stream.onmessage({ type: 'end', data: JSON.stringify({ step: 'action', status: 'finish' }) })
    assert.deepEqual(await pending, result)
  }
})

test('a terminal Lingzhu error reports the missing developer setting and closes the stream', async () => {
  const message = '开发者未在智能体中勾选Rokid账号信息'
  const stream = { closed: false, close() { this.closed = true } }
  const pending = invokeTool({ agent: { invokeAgentApi: () => stream } }, 'test', 'probe', {})
  stream.onmessage({ type: 'end', data: JSON.stringify({
    event: 'error', error_msg: null, answer: message, answer_stream: message, final_answer: message, tools: null,
  }) })
  await assert.rejects(pending, { message: 'workflow_account_info_disabled' })
  assert.equal(stream.closed, true)
})

test('native SSE and SDK errors expose only known diagnostic categories', async t => {
  const logs = []
  t.mock.method(console, 'warn', line => logs.push(line))
  for (const [text, category] of [
    ['未授权', 'workflow_auth_required'], ['agent not found','workflow_not_visible'],
    ['未发布', 'workflow_unpublished'], ['network error','workflow_disconnected'], ['其它错误', 'workflow_error'],
  ]) {
    const stream = { close() {} }
    const pending = invokeTool({ agent: { invokeAgentApi: () => stream } }, 'private-bot', 'probe', {})
    stream.onmessage({ type: 'error', data: JSON.stringify({ message: { content: text + ' private-value' } }) })
    await assert.rejects(pending, { message: category })
    assert.ok(logs.at(-1).endsWith(category + ' frames=1 last=error'))
  }
  await assert.rejects(invokeTool({}, 'private-bot', 'probe', {}), { message: 'workflow_unavailable' })
  await assert.rejects(invokeTool({ agent: { invokeAgentApi() { throw Error('private-value') } } }, 'private-bot', 'probe', {}),
    { message: 'workflow_disconnected' })
  assert.doesNotMatch(logs.join('\n'), /private-bot|private-value/)
})
