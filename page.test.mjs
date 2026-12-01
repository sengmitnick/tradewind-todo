import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Load the real Ink page, replacing only the device modules and the private configuration.
const pageUrl = new URL('./src/pages/index/index.ink', import.meta.url).href
const deviceUrl = 'data:text/javascript,' + encodeURIComponent(`
  export const device = {};
  export default device;
  export const createOpenAPI = () => device.api;
  export const workflowAgentId = 'test-workflow';
  export const workflowReady = true;
  export const debugProfile = false;
`)
const { device } = await import(deviceUrl)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const deviceModule = specifier === 'wx' || specifier === 'open'
    if (deviceModule || (context.parentURL === pageUrl && specifier === '../../lib/config.js')) {
      return { url: deviceUrl, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url !== pageUrl) return next(url, context)
    const ink = readFileSync(new URL(url), 'utf8')
    const [, source] = ink.match(/<script setup>([\s\S]*?)<\/script>/)
    return { format: 'module', source, shortCircuit: true }
  },
})
let definition
try { definition = (await import(pageUrl)).default } finally { hooks.deregister() }

const future = minutes => new Date(Date.now() + minutes * 60000).toISOString()

function glasses() {
  const storage = new Map()
  const calls = []
  const spoken = []
  const rows = new Map()
  const requests = new Map()
  const connection = { loseNextScheduleReply: false, accountId: 'alice' }
  let previousPage

  function plugin(input) {
    switch (input.op) {
      case 'prepare':
        if (!requests.has(input.operationId)) requests.set(input.operationId, 'request-' + (requests.size + 1))
        return { requestId: requests.get(input.operationId) }
      case 'schedule': {
        if (connection.scheduleError) return { error: connection.scheduleError }
        const { requestId, accountId, content, sendAt } = input
        const id = 'notification-' + requestId
        if (!rows.has(id)) rows.set(id, { id, requestId, accountId, content, sendAt, status: 'queued', canCancel: true })
        return { id, requestId, sendAt, status: rows.get(id).status }
      }
      case 'list':
        return { items: [...rows.values()].filter(row => row.accountId === input.accountId), nextCursor: '' }
      case 'cancel': {
        const row = rows.get(input.id)
        if (row?.accountId !== input.accountId || !row.canCancel) return { error: 'cannot_cancel' }
        Object.assign(row, { status: 'cancelled', canCancel: false })
        return { id: row.id, status: row.status, sendAt: row.sendAt }
      }
      default: throw Error('Unexpected operation: ' + input.op)
    }
  }

  Object.assign(device, {
    getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    speech: { playTTS: message => spoken.push(message) },
    api: {
      account: { getProfile: async () => ({ data: { accountId: connection.accountId } }) },
      agent: { invokeAgentApi({ body }) {
        const input = body.question === '查询' ? null : JSON.parse(body.question)
        if (input) calls.push(input)
        const stream = { close() {} }
        queueMicrotask(() => {
          const result = input ? plugin(input) : { protocol: 'tradewind-reminders-v1' }
          if (input?.op === 'schedule' && connection.loseNextScheduleReply) {
            connection.loseNextScheduleReply = false
            stream.onerror()
            return
          }
          const content = 'TRADEWIND_RESULT\n' + JSON.stringify(result)
          stream.onmessage({ type: 'data', data: { step: 'content', message: { content } } })
          stream.onmessage({ type: 'end' })
        })
        return stream
      } },
    },
  })

  // Each voice tool call opens a new page. Storage and the remote rows outlive the page.
  function open(query) {
    previousPage?.onHide()
    previousPage?.onUnload()
    return new Promise(resolve => {
      const page = { ...definition, data: structuredClone(definition.data), setData(update) {
        Object.assign(this.data, update)
        if (update.busy === false) resolve(page)
      } }
      previousPage = page
      page.onLoad(query)
      page.onShow()
    })
  }
  return { open, spoken, rows, connection, calls: op => calls.filter(input => input.op === op) }
}

test('voice creation submits the spoken content and time, and incomplete turns persist across pages', async () => {
  const app = glasses()
  const sendAt = future(30)
  let page = await app.open({ action: 'create', content: '给妹妹买杯子', sendAt })
  assert.equal(page.data.title, '给妹妹买杯子')
  assert.equal(app.calls('schedule')[0].sendAt, sendAt)
  assert.equal(app.calls('schedule')[0].accountId, 'alice')

  page = await app.open({ action: 'create', content: '提醒小组开会' })
  assert.match(page.data.title, /什么时候/)
  assert.equal(app.calls('prepare').length, 1)
  const earliest = Date.now() + 600000
  await app.open({ action: 'create', delaySeconds: 600 })
  const scheduled = app.calls('schedule')[1]
  assert.equal(scheduled.content, '提醒小组开会')
  assert.ok(Date.parse(scheduled.sendAt) >= earliest && Date.parse(scheduled.sendAt) <= Date.now() + 600000)

  const later = future(60)
  page = await app.open({ action: 'create', sendAt: later })
  assert.match(page.data.title, /什么/)
  await app.open({ action: 'create', content: '充眼镜电' })
  assert.equal(app.calls('schedule')[2].sendAt, later)
  assert.equal(app.calls('schedule')[2].content, '充眼镜电')
  assert.ok(app.spoken.some(text => text.includes('充眼镜电')))
  assert.equal(app.rows.size, 3)
})

test('waking an open glasses page sends a final microphone transcript through the intent parser and schedules it', async t => {
  let mic, microphoneClosed = false, modelClosed = false, utterance
  const speech = Object.getOwnPropertyDescriptor(globalThis, 'SpeechRecognition')
  const model = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel')
  t.after(() => {
    if (speech) Object.defineProperty(globalThis, 'SpeechRecognition', speech)
    else delete globalThis.SpeechRecognition
    if (model) Object.defineProperty(globalThis, 'LanguageModel', model)
    else delete globalThis.LanguageModel
  })
  globalThis.SpeechRecognition = class {
    start() { mic = this }
    abort() { microphoneClosed = true }
  }
  globalThis.LanguageModel = {
    availability: async () => 'available',
    create: async () => ({
      async prompt(input) {
        utterance = JSON.parse(input).utterance
        return JSON.stringify({ action: 'create', content: '收拾投影仪', delaySeconds: 30 })
      },
      destroy() { modelClosed = true },
    }),
  }
  const app = glasses()
  const page = await app.open({})
  const completed = new Promise(resolve => {
    const render = page.setData.bind(page)
    page.setData = update => {
      render(update)
      if (update.busy === false) resolve()
    }
  })
  page.onVoiceWakeup()
  assert.ok(mic)
  const transcript = '三十秒后提醒我收拾投影仪'
  mic.onresult({ results: [{ isFinal: false, 0: { transcript: '三十' } }] })
  assert.equal(app.calls('schedule').length, 0)
  mic.onresult({ results: [{ isFinal: true, 0: { transcript } }] })
  await completed
  assert.equal(utterance, transcript)
  assert.equal(app.calls('schedule')[0].content, '收拾投影仪')
  assert.equal(page.data.title, '收拾投影仪')
  assert.ok(microphoneClosed && modelClosed)
})

test('spoken cancellation disambiguates identical names and confirms the original numbered row after reopening', async () => {
  const app = glasses()
  await app.open({ action: 'create', content: '喝水', sendAt: future(10) })
  await app.open({ action: 'create', content: '喝水', sendAt: future(20) })
  const [first, second] = [...app.rows.values()]
  let page = await app.open({ action: 'cancel', content: '喝水' })
  assert.equal(page.data.counter, '1 / 2')
  assert.equal(app.calls('cancel').length, 0)

  // A newly added earlier reminder must not change what “第二条” referred to.
  app.rows.set('other', { ...first, id: 'other', sendAt: future(5) })
  page = await app.open({ action: 'cancel', index: 2 })
  assert.match(page.data.primaryText, /确认取消/)
  assert.equal(app.calls('cancel').length, 0)
  await app.open({ action: 'confirmCancel' })
  await app.open({ action: 'confirmCancel' })
  assert.deepEqual(app.calls('cancel'), [{ op: 'cancel', accountId: 'alice', id: second.id }])
  assert.equal(first.status, 'queued')
  assert.equal(second.status, 'cancelled')
})

test('a lost schedule acknowledgement reuses the original requestId and time from device storage after reopening', async () => {
  const app = glasses()
  app.connection.loseNextScheduleReply = true
  const page = await app.open({ action: 'create', content: '带充电线', delaySeconds: 900 })
  assert.match(page.data.primaryText, /重试/)
  assert.equal(app.rows.size, 1)
  await app.open({ action: 'create', content: '带雨伞', delaySeconds: 900 })
  assert.equal(app.calls('schedule').length, 1)
  await app.open({ action: 'retry' })
  assert.equal(app.calls('prepare').length, 1)
  const [original, replay] = app.calls('schedule')
  assert.deepEqual(replay, original)
  assert.ok(original.requestId)
  assert.equal(app.rows.size, 1)
  assert.equal((await app.open({ action: 'upcoming' })).data.title, '带充电线')
})

test('read, next and previous speak the original numbered results across pages even after an earlier reminder arrives', async () => {
  const app = glasses()
  for (const [content, delay] of [['上台分享', 25], ['回答问题', 40], ['归还麦克风', 65]]) {
    await app.open({ action: 'create', content, sendAt: future(delay) })
  }
  assert.equal((await app.open({ action: 'upcoming' })).data.title, '上台分享')
  const [first] = app.rows.values()
  app.rows.set('new', { ...first, id: 'new', content: '布置场地', sendAt: future(5) })
  for (const [cmd, title, counter] of [
    [{ action: 'next' }, '回答问题', '2 / 3'],
    [{ action: 'read', index: 3 }, '归还麦克风', '3 / 3'],
    [{ action: 'previous' }, '回答问题', '2 / 3'],
  ]) {
    const page = await app.open(cmd)
    assert.equal(page.data.title, title)
    assert.equal(page.data.counter, counter)
    assert.ok(app.spoken.at(-1).includes(title))
  }
})

test('a definitive quota rejection allows a new request; abandoning an uncertain retry keeps its remote reminder', async () => {
  const app = glasses()
  const create = content => app.open({ action: 'create', content, delaySeconds: 600 })
  app.connection.scheduleError = 'monthly_quota_exceeded'
  await create('购买电池')
  assert.ok(app.spoken.at(-1).includes('额度'))
  assert.equal(app.rows.size, 0)
  app.connection.scheduleError = ''
  app.connection.loseNextScheduleReply = true
  await create('检查投影')
  assert.equal(app.rows.size, 1)
  await app.open({ action: 'abandonRetry' })
  await create('结束直播')
  assert.deepEqual([...app.rows.values()].map(row => [row.content, row.status]), [['检查投影', 'queued'], ['结束直播', 'queued']])
  assert.equal(app.calls('cancel').length, 0)
})

test('history and overdue read current delivery state and confirmation cannot cancel a dispatched or foreign reminder', async () => {
  const app = glasses()
  await app.open({ action: 'create', content: '看火车时间', sendAt: future(15) })
  await app.open({ action: 'cancel', content: '看火车时间' })
  const [row] = app.rows.values()
  Object.assign(row, { sendAt: future(-1), status: 'sent', canCancel: false })
  await app.open({ action: 'confirmCancel' })
  assert.equal(app.calls('cancel').length, 0)
  for (const action of ['overdue', 'history', 'all']) {
    const page = await app.open({ action })
    assert.equal(page.data.title, '看火车时间')
    assert.match(page.data.detail, /云端已受理/)
  }
  assert.equal((await app.open({ action: 'upcoming' })).data.counter, '')
  await app.open({ action: 'create', content: '接人', sendAt: future(30) })
  await app.open({ action: 'cancel', content: '接人' })
  app.connection.accountId = 'bob'
  await app.open({ action: 'confirmCancel' })
  assert.equal(app.calls('cancel').length, 0)
  assert.equal((await app.open({ action: 'all' })).data.counter, '')
  assert.equal(app.calls('list').at(-1).accountId, 'bob')
})
