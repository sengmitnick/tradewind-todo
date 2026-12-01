import test from 'node:test'
import assert from 'node:assert/strict'
import { submitTask, storageKey } from './src/lib/todo.js'
import { invokeTool } from './src/lib/workflow.js'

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
