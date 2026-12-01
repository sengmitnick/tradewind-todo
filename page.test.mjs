import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { afterEach } from 'node:test'

// Load the real Ink page, replacing only the device modules and the private configuration.
const pageUrl = new URL('./src/pages/index/index.ink', import.meta.url).href
const deviceUrl = 'data:text/javascript,' + encodeURIComponent(`
  export const device = {};
  export default device;
  export const createOpenAPI = () => device.api;
  export const workflowAgentId = 'test-workflow';
  export let workflowReady = true;
  export function setWorkflowReady(value) { workflowReady = value; }
  export const debugProfile = false;
`)
const { device, setWorkflowReady } = await import(deviceUrl)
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

const nativeStorageCalls = []
function unsupportedStorage(method) {
  return () => {
    nativeStorageCalls.push(method)
    throw Error('lock_shared() not supported')
  }
}

afterEach(() => {
  delete globalThis.getApp
  assert.deepEqual(nativeStorageCalls.splice(0), [], 'page actions must never access native storage')
})

function keyUp(page, code) {
  let consumed = false
  page.onKeyUp({ code, preventDefault() { consumed = true } })
  return consumed
}

async function press(page, code) {
  const consumed = keyUp(page, code)
  // All SDK responses in this harness arrive in microtasks, as do any chained queries.
  await new Promise(resolve => setImmediate(resolve))
  return consumed
}

function storedReminder(id, content, minutes, status = 'queued') {
  return { id, requestId: 'original-' + id, accountId: 'alice', content, sendAt: future(minutes),
    status, canCancel: status === 'queued' }
}

function glasses() {
  let runtime = { globalData: {} }
  const calls = []
  const spoken = []
  const rows = new Map()
  const requests = new Map()
  const connection = { loseNextScheduleReply: false, accountId: 'alice' }
  let previousPage
  globalThis.getApp = () => {
    if (connection.failNextAppLookup) {
      connection.failNextAppLookup = false
      throw Error('App temporarily unavailable')
    }
    return runtime
  }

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
    getStorageSync: unsupportedStorage('getStorageSync'),
    setStorageSync: unsupportedStorage('setStorageSync'),
    removeStorageSync: unsupportedStorage('removeStorageSync'),
    speech: { playTTS: message => spoken.push(message) },
    api: {
      account: { getProfile: async () => {
        if (connection.profileGate) await connection.profileGate.promise
        return { data: { accountId: connection.accountId } }
      } },
      agent: { invokeAgentApi({ body }) {
        const input = body.question === '查询' ? null : JSON.parse(body.question)
        if (input) calls.push(input)
        const stream = { close() {} }
        queueMicrotask(async () => {
          if (input?.op === 'list' && connection.listGate) {
            const gate = connection.listGate
            connection.listGate = null
            await gate.promise
          }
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

  function closePage() {
    previousPage?.onHide()
    previousPage?.onUnload()
    previousPage = null
  }

  function coldStart(query) {
    closePage()
    runtime = { globalData: {} }
    return launch(query).ready
  }

  // Voice commands reopen the Ink page in the current app runtime.
  function launch(query) {
    closePage()
    const opened = Promise.withResolvers()
    const page = { ...definition, data: structuredClone(definition.data), setData(update) {
      Object.assign(this.data, update)
      if (update.busy === false) opened.resolve(page)
    } }
    previousPage = page
    page.onLoad(query)
    page.onShow()
    return { page, ready: opened.promise }
  }
  return { launch, open: query => launch(query).ready, coldStart, spoken, rows, connection, calls: op => calls.filter(input => input.op === op) }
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
  assert.match(app.spoken.at(-1), /确认取消/)
  assert.equal(page.data.title, second.content)
  assert.equal(app.calls('cancel').length, 0)
  await app.open({ action: 'confirmCancel' })
  await app.open({ action: 'confirmCancel' })
  assert.deepEqual(app.calls('cancel'), [{ op: 'cancel', accountId: 'alice', id: second.id }])
  assert.equal(first.status, 'queued')
  assert.equal(second.status, 'cancelled')
})

test('after a lost acknowledgement, another page in the same session retries the original requestId and time', async () => {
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

test('a temporary getApp failure still allows a retry using the active session and the next page to query the cloud', async () => {
  const app = glasses()
  app.connection.loseNextScheduleReply = true
  await app.open({ action: 'create', content: '给翻页笔充电', delaySeconds: 600 })
  const [original] = app.calls('schedule')
  app.connection.failNextAppLookup = true
  const page = await app.open({ action: 'retry' })
  assert.equal(app.connection.failNextAppLookup, false)
  assert.equal(page.data.title, original.content)
  assert.deepEqual(app.calls('schedule'), [original, original])
  assert.equal(app.calls('prepare').length, 1)
  assert.equal((await app.open({})).data.title, original.content)
  assert.equal(app.rows.size, 1)
})

test('after a cold start a lost acknowledgement is reconciled by querying the cloud, even on explicit retry', async () => {
  const app = glasses()
  app.connection.loseNextScheduleReply = true
  const pending = await app.open({ action: 'create', content: '归还展台钥匙', delaySeconds: 900 })
  assert.match(pending.data.primaryText, /重试/)
  const listsBeforeRestart = app.calls('list').length
  const page = await app.coldStart({})
  assert.equal(page.data.title, '归还展台钥匙')
  assert.ok(app.calls('list').length > listsBeforeRestart)
  await app.open({ action: 'retry' })
  assert.equal(app.calls('prepare').length, 1)
  assert.equal(app.calls('schedule').length, 1)
  assert.equal(app.calls('cancel').length, 0)
  assert.equal(app.rows.size, 1)
})

test('a cold start drops a pending cancellation, including when confirmCancel is the launch action', async () => {
  const app = glasses()
  const row = storedReminder('reserved', '拿话筒', 15)
  app.rows.set(row.id, row)
  await app.open({ action: 'cancel', content: row.content })
  assert.match(app.spoken.at(-1), /确认取消/)
  const listsBeforeRestart = app.calls('list').length
  await app.coldStart({ action: 'confirmCancel' })
  assert.ok(app.calls('list').length > listsBeforeRestart)
  assert.equal(app.calls('cancel').length, 0)
  assert.equal(row.status, 'queued')
})

test('an uncertain request remains scoped to its account across glasses handoffs', async () => {
  const app = glasses()
  app.connection.loseNextScheduleReply = true
  await app.open({ action: 'create', content: '拿演示机', delaySeconds: 900 })
  const [original] = app.calls('schedule')
  app.connection.accountId = 'bob'
  const other = await app.open({ action: 'retry' })
  assert.match(other.data.title, /没有待提醒/)
  assert.equal(app.calls('schedule').length, 1)
  assert.equal(app.calls('list').at(-1).accountId, 'bob')
  app.connection.accountId = 'alice'
  await app.open({ action: 'retry' })
  assert.deepEqual(app.calls('schedule'), [original, original])
  assert.equal(app.calls('prepare').length, 1)
  assert.equal(app.rows.size, 1)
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

async function focus(page, label) {
  const seen = []
  while (page.data.focusLabel !== label) {
    const current = page.data.focusLabel
    assert.ok(current && !seen.includes(current), 'Could not reach ' + label + ' from ' + JSON.stringify(seen))
    seen.push(current)
    assert.equal(await press(page, 'ArrowDown'), true)
  }
}

async function choose(page, label) {
  await focus(page, label)
  assert.equal(await press(page, 'Enter'), true)
}

test('temple gestures can leave an empty home, browse distinct history and overdue views, and return home', async () => {
  const app = glasses()
  for (const row of [
    storedReminder('a', '早上发资料', -60, 'sent'),
    storedReminder('b', '下午前寄出', 30, 'cancelled'),
    storedReminder('c', '刚刚收到', -5, 'opened'),
  ]) app.rows.set(row.id, row)
  const page = await app.open({})
  assert.match(page.data.title, /没有待提醒/)
  assert.equal(page.data.focusLabel, '新建提醒')
  assert.match(page.data.hint, /滑动/)
  assert.match(page.data.hint, /单击/)
  assert.equal(page.data.previousChoice, '')
  assert.equal(page.data.nextChoice, '待提醒')
  assert.equal(await press(page, 'Backspace'), false, 'the host can leave from home')
  await choose(page, '待提醒')
  assert.match(page.data.title, /没有待提醒/)
  assert.equal(await press(page, 'Backspace'), true)
  await choose(page, '提醒记录')
  assert.equal(page.data.title, '下午前寄出')
  assert.equal(page.data.counter, '1 / 3')
  assert.equal(await press(page, 'ArrowDown'), true)
  assert.equal(page.data.title, '刚刚收到')
  assert.equal(await press(page, 'ArrowUp'), true)
  assert.equal(page.data.title, '下午前寄出')
  assert.equal(await press(page, 'Backspace'), true)
  await choose(page, '已到点')
  assert.equal(page.data.counter, '1 / 2')
  assert.equal(page.data.title, '刚刚收到')
  await press(page, 'Enter')
  assert.equal(page.data.title, '刚刚收到')
  assert.equal(await press(page, 'Backspace'), true)
  assert.equal(page.data.counter, '1 / 2')
  assert.equal(await press(page, 'Backspace'), true)
  assert.equal(await press(page, 'Backspace'), false)
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)
})

test('a timer can be set silently, backs out before committing and submits once on repeated confirmation', async () => {
  const app = glasses()
  const page = await app.open({})
  await choose(page, '新建提醒')
  await choose(page, '计时提醒')
  await choose(page, '1分钟后')
  await press(page, 'Backspace')
  await choose(page, '5分钟后')
  assert.equal(page.data.focusLabel, '确认创建')
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
  const start = Date.now()
  assert.equal(keyUp(page, 'Enter'), true)
  keyUp(page, 'Enter')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.calls('prepare').length, 1)
  assert.equal(app.calls('schedule').length, 1)
  const [request] = app.calls('schedule')
  assert.equal(request.content, '5分钟计时结束')
  assert.equal(request.accountId, 'alice')
  assert.ok(Date.parse(request.sendAt) >= start + 300000 && Date.parse(request.sendAt) <= Date.now() + 300000)
  assert.equal(app.rows.size, 1)
})

test('temple cancellation defaults to keeping the selected reminder and rechecks its immutable id', async () => {
  const app = glasses()
  const first = storedReminder('a', '去取快递', 10)
  const second = storedReminder('b', '去取快递', 20)
  app.rows.set(first.id, first)
  app.rows.set(second.id, second)
  const page = await app.open({})
  await choose(page, '待提醒')
  await press(page, 'ArrowDown')
  assert.equal(page.data.counter, '2 / 2')
  await press(page, 'Enter')
  assert.notEqual(page.data.focusLabel, '取消这条')
  await choose(page, '取消这条')
  assert.equal(page.data.focusLabel, '保留提醒')
  await press(page, 'Enter')
  assert.equal(app.calls('cancel').length, 0)
  assert.equal(second.status, 'queued')

  // The user selects the same row again, and another reminder arrives before confirmation.
  const list = await app.open({})
  await choose(list, '待提醒')
  await press(list, 'ArrowDown')
  await press(list, 'Enter')
  await choose(list, '取消这条')
  app.rows.set('earlier', storedReminder('earlier', first.content, 5))
  await choose(list, '确认取消')
  assert.deepEqual(app.calls('cancel'), [{ op: 'cancel', accountId: 'alice', id: second.id }])
  assert.equal(first.status, 'queued')
  assert.equal(second.status, 'cancelled')
})

test('repeating an item from the history creates a new reminder from its actual content', async () => {
  const app = glasses()
  const previous = storedReminder('delivered', '提醒我找蓝色工具箱', -25, 'sent')
  const original = structuredClone(previous)
  app.rows.set(previous.id, previous)
  const page = await app.open({})
  await choose(page, '提醒记录')
  await press(page, 'Enter')
  await choose(page, '再提醒一次')
  await choose(page, '10分钟后')
  assert.equal(app.calls('schedule').length, 0)
  await choose(page, '确认创建')
  const [request] = app.calls('schedule')
  assert.equal(request.content, previous.content)
  assert.notEqual(request.requestId, previous.requestId)
  assert.deepEqual(app.rows.get(previous.id), original)
  assert.equal(app.rows.size, 2)
})

test('a reminder selected for repeating cannot be sent to a different account after device handoff', async () => {
  const app = glasses()
  const row = storedReminder('old', '归还钥匙', -2, 'opened')
  app.rows.set(row.id, row)
  const page = await app.open({})
  await choose(page, '提醒记录')
  await press(page, 'Enter')
  await choose(page, '再提醒一次')
  await choose(page, '1分钟后')
  app.connection.accountId = 'bob'
  await choose(page, '确认创建')
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.rows.size, 1)
  assert.equal(app.rows.get(row.id).status, 'opened')
  assert.notEqual(page.data.title, row.content)
})

test('the registered full-screen entry keeps the startup view until profile and real reminders are available', async () => {
  const appJson = JSON.parse(readFileSync(new URL('./src/app.json', import.meta.url), 'utf8'))
  assert.equal(appJson.entryPagePath, 'pages/index/index')
  assert.ok(appJson.pages.includes(appJson.entryPagePath))
  const pageDefinition = readFileSync(new URL(pageUrl), 'utf8').match(/<script def>([\s\S]*?)<\/script>/)[1]
  assert.equal(JSON.parse(pageDefinition).target, '_blank')

  const app = glasses()
  const profileGate = app.connection.profileGate = Promise.withResolvers()
  const listGate = app.connection.listGate = Promise.withResolvers()
  const pending = storedReminder('pending', '拿会议资料', 15)
  app.rows.set(pending.id, pending)
  const { page, ready } = app.launch({})
  assert.equal(page.data.booting, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.calls('list').length, 0)
  profileGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.calls('list').length, 1)
  assert.equal(page.data.booting, true)
  listGate.resolve()
  await ready
  assert.equal(page.data.booting, false)
  assert.equal(page.data.focusLabel, '新建提醒')
  assert.equal(page.data.title, pending.content)
})

test('failed and unconfigured launches leave the startup view, and the wearer can retry after reconnecting', async t => {
  const app = glasses()
  const profileGate = app.connection.profileGate = Promise.withResolvers()
  const { page, ready } = app.launch({})
  await new Promise(resolve => setImmediate(resolve))
  profileGate.reject(Error('account_profile_timeout'))
  await ready
  assert.equal(page.data.booting, false)
  assert.match(page.data.detail + page.data.title, /超时/)
  app.connection.profileGate = null
  await choose(page, '重新读取')
  assert.match(page.data.title, /没有待提醒/)
  assert.equal(app.calls('list').length, 1)

  setWorkflowReady(false)
  t.after(() => setWorkflowReady(true))
  const unconfigured = glasses()
  const blocked = await unconfigured.open({})
  assert.equal(blocked.data.booting, false)
  assert.match(blocked.data.title, /工作流/)
  assert.equal(unconfigured.calls('list').length, 0)
})

test('the back gesture leaves a slow history read and its late response cannot replace the home view', async () => {
  const app = glasses()
  const past = storedReminder('past', '之前的事项', -1, 'sent')
  const current = storedReminder('now', '接下来的事项', 30)
  app.rows.set(past.id, past)
  app.rows.set(current.id, current)
  const page = await app.open({})
  const listGate = app.connection.listGate = Promise.withResolvers()
  await choose(page, '提醒记录')
  assert.equal(page.data.busy, true)
  assert.equal(await press(page, 'Backspace'), true)
  listGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.busy, false)
  assert.equal(page.data.title, current.content)
  assert.equal(await press(page, 'Backspace'), false)
})
