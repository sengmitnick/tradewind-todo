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
  export class SpeechRecognition {
    constructor() { return new globalThis.SpeechRecognition(); }
  }
  export const LanguageModel = {
    availability: (...args) => globalThis.LanguageModel.availability(...args),
    create: (...args) => globalThis.LanguageModel.create(...args)
  };
  export const workflowAgentId = 'test-workflow';
  export let workflowReady = true;
  export function setWorkflowReady(value) { workflowReady = value; }
  export const debugProfile = false;
`)
const { device, setWorkflowReady } = await import(deviceUrl)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const deviceModule = ['wx', 'open', 'speech', 'language-model'].includes(specifier)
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
const openDevices = new Set()
const defaultBackHandlers = new WeakMap()
function unsupportedStorage(method) {
  return () => {
    nativeStorageCalls.push(method)
    throw Error('lock_shared() not supported')
  }
}

afterEach(() => {
  for (const close of openDevices) close()
  openDevices.clear()
  delete globalThis.getApp
  delete globalThis.window
  assert.deepEqual(nativeStorageCalls.splice(0), [], 'page actions must never access native storage')
})

function inputClock(t) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  return milliseconds => { now += milliseconds }
}

function keyUp(page, code) {
  let consumed = false
  const event = { preventDefault() { consumed = true } }
  if (code !== undefined) event.code = code
  page.onKeyUp(event)
  if (code === 'Backspace' && !consumed) defaultBackHandlers.get(page)?.()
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

function glasses({ honorsDefaultBack = true } = {}) {
  let runtime = { globalData: {} }
  const calls = []
  const spoken = []
  const rows = new Map()
  const requests = new Map()
  const connection = { loseNextScheduleReply: false, accountId: 'alice', profileReads: 0 }
  const host = { closes: 0, defaultBacks: 0 }
  globalThis.window = { close() { host.closes++ } }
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
        connection.profileReads++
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
  openDevices.add(closePage)

  function coldStart(query) {
    closePage()
    runtime = { globalData: {} }
    return launch(query).ready
  }

  // Voice commands reopen the Ink page in the current app runtime.
  function launch(query) {
    closePage()
    const opened = Promise.withResolvers()
    const renders = []
    const page = { ...definition, data: structuredClone(definition.data), setData(update) {
      renders.push(update)
      Object.assign(this.data, update)
      if (update.busy === false) opened.resolve(page)
    } }
    previousPage = page
    defaultBackHandlers.set(page, () => {
      if (previousPage !== page) return
      host.defaultBacks++
      if (honorsDefaultBack) closePage()
    })
    page.onLoad(query)
    page.onShow()
    return { page, ready: opened.promise, renders }
  }
  return { launch, open: query => launch(query).ready, coldStart, spoken, rows, connection, host, calls: op => calls.filter(input => input.op === op) }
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

async function until(check, message) {
  const deadline = Date.now() + 3000
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(check(), message)
}

function voiceHost(t, toolsByUtterance = {}) {
  const microphones = []
  const heard = []
  const models = []
  class Recognition {
    start() { microphones.push(this) }
    stop() { this.stopCount = (this.stopCount || 0) + 1; this.onend?.() }
    abort() { this.aborted = true }
    result(segments) {
      this.onresult?.({ resultIndex: 0, results: segments.map(([transcript, isFinal]) =>
        Object.assign([{ transcript }], { isFinal })) })
    }
    say(text) {
      this.result([[text, true]])
      this.onend?.()
    }
  }
  const originals = ['SpeechRecognition', 'LanguageModel'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  globalThis.SpeechRecognition = Recognition
  globalThis.LanguageModel = {
    availability: async () => 'available',
    create: async options => {
      const session = new EventTarget()
      models.push(session)
      session.prompt = async prompt => {
        const { utterance } = JSON.parse(prompt)
        heard.push(utterance)
        const invocation = await toolsByUtterance[utterance]
        if (!invocation) return ''
        if (typeof invocation === 'string') return invocation
        const [functionName, args] = invocation
        assert.ok(options.tools.some(tool => tool.function?.name === functionName || tool.name === functionName))
        session.dispatchEvent(Object.assign(new Event('toolcall'), {
          toolType: 'function', isComplete: true, functionName, arguments: args, callId: 'call-1',
        }))
        return ''
      }
      session.destroy = () => { session.destroyed = true }
      return session
    },
  }
  return { microphones, heard, models }
}

const emptyVoiceLaunch = { action: '创建提醒', content: null, delaySeconds: null, sendAt: null }

test('opening the app, even when the host routes an empty create, silently shows upcoming reminders', async t => {
  const voice = voiceHost(t)
  const app = glasses()
  const row = storedReminder('upcoming', '取会场胸卡', 7)
  app.rows.set(row.id, row)
  const openings = ['打开', '进入', '启动'].flatMap(verb =>
    ['信风提醒', '信封提醒'].map(name => ({ action: verb + name })))
  for (const query of [
    {}, { action: null, content: null, delaySeconds: null, sendAt: null },
    emptyVoiceLaunch, { ...emptyVoiceLaunch, action: 'create' },
    { ...emptyVoiceLaunch, action: 'create', content: '打开信封提醒' }, ...openings,
  ]) {
    const page = await app.open(query)
    assert.equal(page.data.title, row.content, JSON.stringify(query))
    assert.equal(page.data.focusLabel, '待提醒', JSON.stringify(query))
    assert.deepEqual(app.spoken, [])
    assert.equal(voice.microphones.length, 0)
    assert.equal(app.calls('prepare').length, 0)
    assert.equal(app.calls('schedule').length, 0)
    assert.equal(app.calls('cancel').length, 0)
  }
})

test('a wakeup on the home screen uses only the completed utterance to create a reminder', async t => {
  const utterance = '三十秒后提醒我收拾投影仪'
  const interpretation = Promise.withResolvers()
  const voice = voiceHost(t, { [utterance]: interpretation.promise })
  const app = glasses()
  const page = await app.open({})
  const originalTitle = page.data.title
  let wakeHandled = false
  page.onVoiceWakeup({ keyword: 'clickAiAssist', preventDefault() { wakeHandled = true } })
  assert.equal(wakeHandled, true)
  assert.equal(voice.microphones.length, 1, 'the wake handler must open the mic synchronously')
  assert.equal(page.data.voiceState, '聆听中')
  assert.equal(page.data.voiceTranscript, '')
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
  const [mic] = voice.microphones
  let keptFocus = false
  page.onVoiceWakeup({ preventDefault() { keptFocus = true } })
  assert.equal(keptFocus, true)
  assert.equal(voice.microphones.length, 1)
  assert.equal(keyUp(page, 'Enter'), true, 'consume the synthetic tap when releasing the long press')
  assert.equal(keyUp(page, ''), true)
  assert.equal(keyUp(page), true)
  page.activate({ type: 'tap' })
  assert.equal(mic.stopCount || 0, 0)
  assert.equal(page.data.voiceState, '聆听中')
  assert.equal(mic.interimResults, true)
  const lengthy = '等分享结束以后提醒我去会议室收拾演示用的投影仪和翻页笔然后一起交给现场负责的同事'
  mic.result([[lengthy, false]])
  assert.equal(page.data.voiceTranscript, lengthy)
  assert.ok(page.data.voiceCaption.length < lengthy.length)
  assert.ok(page.data.voiceCaption.endsWith('现场负责的同事'))
  const initialPulse = page.data.voicePulse
  mic.result([['三十秒后提醒我收', false]])
  assert.equal(page.data.voiceTranscript, '三十秒后提醒我收')
  assert.equal(page.data.voiceCaption, '三十秒后提醒我收')
  assert.ok([0, 1, 2].includes(page.data.voicePulse))
  assert.notEqual(page.data.voicePulse, initialPulse)
  mic.result([['三十秒后', true], ['提醒我拿投影仪', false]])
  assert.equal(page.data.voiceTranscript, '三十秒后提醒我拿投影仪')
  assert.equal(page.data.title, originalTitle)
  assert.deepEqual(voice.heard, [])
  assert.equal(app.calls('schedule').length, 0)
  // This Enter is a separate tap after the long-press release guard.
  const now = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => now() + 1000)
  const earliest = Date.now() + 30000
  mic.result([[utterance, true]])
  assert.equal(page.data.voiceTranscript, utterance)
  assert.deepEqual(voice.heard, [])
  assert.equal(await press(page, 'Enter'), true)
  assert.equal(mic.stopCount, 1)
  await until(() => voice.heard.length === 1, 'the completed transcript must reach the model')
  assert.equal(page.data.voiceState, '识别中')
  assert.equal(page.data.voiceTranscript, utterance)
  assert.equal(page.data.title, originalTitle)
  assert.equal(app.calls('prepare').length, 0)
  interpretation.resolve(['create_reminder', { content: '收拾投影仪', delaySeconds: 30 }])
  await until(() => !page.data.busy && page.data.title === '收拾投影仪', 'the spoken reminder was not accepted')
  assert.deepEqual(voice.heard, [utterance])
  assert.equal(app.calls('prepare').length, 1)
  assert.equal(app.calls('schedule').length, 1)
  const [scheduled] = app.calls('schedule')
  assert.equal(scheduled.content, '收拾投影仪')
  assert.ok(Date.parse(scheduled.sendAt) >= earliest && Date.parse(scheduled.sendAt) <= Date.now() + 30000)
  assert.ok(voice.models[0].destroyed)
  assert.equal(page.data.voiceState, '')
  assert.equal(page.data.voiceTranscript, '')
  assert.equal(page.data.voiceCaption, '')
})

test('an in-app request to create a reminder prompts for both missing fields hands-free', async t => {
  const first = '创建提醒'
  const second = '带充电线'
  const third = '十分钟后'
  const voice = voiceHost(t, {
    [first]: ['create_reminder', {}],
    [second]: ['create_reminder', { content: '带充电线' }],
    [third]: ['create_reminder', { delaySeconds: 600 }],
  })
  const app = glasses()
  const page = await app.open({})
  page.onVoiceWakeup({ preventDefault() {} })
  await until(() => voice.microphones.length === 1, 'the first turn did not start')
  voice.microphones[0].say(first)
  await until(() => voice.microphones.length === 2, 'the follow-up did not start automatically')
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
  voice.microphones[1].say(second)
  await until(() => voice.microphones.length === 3, 'the time follow-up did not start automatically')
  assert.equal(app.calls('prepare').length, 0)
  voice.microphones[2].say(third)
  await until(() => !page.data.busy && page.data.title === '带充电线', 'the reminder was not created')
  assert.equal(app.calls('prepare').length, 1)
  assert.equal(app.calls('schedule').length, 1)
  assert.equal(app.calls('schedule')[0].content, '带充电线')
})

test('voice wakeup opens the existing reminder list and reads its cloud result aloud', async t => {
  const utterance = '帮我看看接下来有什么提醒'
  const voice = voiceHost(t, { [utterance]: ['list_reminders', { view: 'upcoming' }] })
  const app = glasses()
  const reminder = storedReminder('live', '拿演示遥控器', 2)
  app.rows.set(reminder.id, reminder)
  const page = await app.open({})
  assert.deepEqual(voice.microphones, [])
  assert.deepEqual(app.spoken, [])
  const reads = app.calls('list').length
  page.onVoiceWakeup({ preventDefault() {} })
  await until(() => voice.microphones.length === 1, 'wakeup did not start recognition')
  voice.microphones[0].say(utterance)
  await until(() => app.spoken.some(text => text.includes(reminder.content)), 'voice request must read the selected result')
  assert.ok(app.calls('list').length > reads)
  assert.deepEqual(voice.heard, [utterance])
  assert.equal(app.calls('schedule').length, 0)
})

test('an existing Studio host that returns a structured JSON reply still handles spoken lists', async t => {
  const utterance = '查一下我之前设过的提醒'
  const voice = voiceHost(t, { [utterance]: JSON.stringify({ action: 'history' }) })
  const app = glasses()
  const row = storedReminder('earlier', '发活动邀请', -30, 'sent')
  app.rows.set(row.id, row)
  const page = await app.open({})
  page.onVoiceWakeup({ preventDefault() {} })
  await until(() => voice.microphones.length === 1, 'wakeup did not start recognition')
  voice.microphones[0].say(utterance)
  await until(() => app.spoken.some(text => text.includes(row.content)), 'the history result was not read')
  assert.equal(page.data.title, row.content)
  assert.deepEqual(voice.heard, [utterance])
  assert.equal(app.calls('prepare').length, 0)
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

test('after a lost acknowledgement, only a spoken retry on the reopened page resends the original requestId and time', async t => {
  const advance = inputClock(t)
  const utterance = '重试原预约'
  const voice = voiceHost(t, { [utterance]: ['reminder_control', { action: 'retry' }] })
  const app = glasses()
  app.connection.loseNextScheduleReply = true
  const page = await app.open({ action: 'create', content: '带充电线', delaySeconds: 900 })
  advance(650)
  assert.match(Object.values(page.data).join(' '), /重试/)
  assert.doesNotMatch(page.data.focusLabel, /重试/)
  await press(page, 'Enter')
  assert.equal(app.calls('schedule').length, 1)
  assert.equal(app.rows.size, 1)
  const reopened = await app.open({ action: 'create', content: '带雨伞', delaySeconds: 900 })
  assert.equal(app.calls('schedule').length, 1)
  reopened.onVoiceWakeup({ preventDefault() {} })
  await until(() => voice.microphones.length === 1, 'wakeup must allow an explicit retry')
  voice.microphones[0].say(utterance)
  await until(() => !reopened.data.busy && app.calls('schedule').length === 2, 'explicit retry was not submitted')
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
  assert.match(Object.values(pending.data).join(' '), /重试/)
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

test('one physical swipe changes focus once even when the host emits horizontal events before the vertical key', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const pending = storedReminder('pending', '去签到', 10)
  app.rows.set(pending.id, pending)
  const page = await app.open({})
  advance(650)
  page.onKeyUp()
  page.onKeyUp({ code: '', repeat: true })
  assert.equal(page.data.focusLabel, '待提醒')
  for (const code of ['GlobalHook', 'ArrowLeft', 'ArrowRight', 'F7']) {
    await press(page, code)
    assert.equal(page.data.focusLabel, '待提醒', code)
  }
  page.onKeyUp({ code: 'ArrowRight' })
  page.onKeyUp({ code: 'ArrowDown' })
  assert.equal(page.data.focusLabel, '提醒记录')
  for (const code of ['ArrowLeft', 'ArrowLeft', 'ArrowUp']) page.onKeyUp({ code })
  assert.equal(page.data.focusLabel, '待提醒')
  page.onKeyUp({ code: 'Enter' })
  assert.equal(page.data.primaryText, '取消这条')
  page.onKeyUp({})
  assert.equal(page.data.focusLabel, '保留提醒')
  for (const code of ['ArrowRight', 'ArrowDown']) page.onKeyUp({ code })
  assert.equal(page.data.focusLabel, '确认取消')
  for (const code of ['ArrowLeft', 'ArrowLeft', 'ArrowUp']) page.onKeyUp({ code })
  assert.equal(page.data.focusLabel, '保留提醒')
  assert.equal(pending.status, 'queued')
  assert.equal(app.calls('cancel').length, 0)
})

test('fresh and reused pages suppress the opening gesture tail but accept a deliberate tap after 650 ms', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const row = storedReminder('pending', '领场地钥匙', 8)
  app.rows.set(row.id, row)
  const page = await app.open({})
  for (const code of ['', undefined, 'Enter']) {
    advance(649)
    assert.equal(keyUp(page, 'Enter'), true)
    assert.equal(keyUp(page, ''), true)
    assert.equal(keyUp(page), true)
    page.activate({ type: 'tap' })
    assert.equal(page.data.focusLabel, '待提醒')
    assert.equal(page.data.counter, '1 条')
    advance(1)
    assert.equal(await press(page, code), true)
    assert.equal(page.data.primaryText, '取消这条')
    assert.equal(page.data.counter, '1 / 1')
    page.onHide()
    page.onShow()
    await until(() => !page.data.busy, 'the reused page must finish refreshing')
  }
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)
})

test('while home is loading, swipes select a category and taps wait for its rows without starting any operation', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const profile = app.connection.profileGate = Promise.withResolvers()
  const list = app.connection.listGate = Promise.withResolvers()
  const sent = storedReminder('sent', '已送达的票据', -12, 'sent')
  app.rows.set(sent.id, sent)
  const { page, ready } = app.launch({})
  advance(650)
  assert.equal(await press(page, 'ArrowDown'), true)
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(page.data.busy, true)
  assert.equal(await press(page, ''), true)
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(app.calls('list').length, 0)
  profile.resolve()
  await until(() => app.calls('list').length === 1, 'the original read must reach the workflow')
  assert.equal(await press(page, 'Enter'), true)
  page.activate({ type: 'tap' })
  assert.equal(page.data.focusLabel, '提醒记录')
  list.resolve()
  await ready
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(page.data.title, sent.content)
  assert.equal(page.data.counter, '1 条')
  advance(300)
  assert.equal(await press(page, 'Enter'), true)
  assert.equal(page.data.counter, '1 / 1')
  assert.equal(app.connection.profileReads, 1)
  assert.equal(app.calls('list').length, 1)
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)
})

test('a swipe previews each real category; one click browses its rows in place and back returns to that category', async t => {
  const advance = inputClock(t)
  const app = glasses()
  for (const row of [
    storedReminder('a', '早上发资料', -60, 'sent'),
    storedReminder('b', '下午前寄出', 30, 'cancelled'),
    storedReminder('c', '刚刚收到', -5, 'opened'),
  ]) app.rows.set(row.id, row)
  const page = await app.open({})
  assert.equal(page.data.focusLabel, '待提醒')
  assert.match(page.data.title, /没有待提醒/)
  advance(650)
  await press(page, 'ArrowDown')
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(page.data.title, '下午前寄出')
  await press(page, 'Enter')
  assert.equal(page.data.title, '下午前寄出')
  assert.equal(page.data.counter, '1 / 3')
  await press(page, 'ArrowDown')
  assert.equal(page.data.title, '刚刚收到')
  await press(page, 'ArrowDown')
  assert.equal(page.data.title, '早上发资料')
  assert.equal(await press(page, 'Backspace'), true)
  assert.equal(page.data.focusLabel, '提醒记录')
  await press(page, 'ArrowDown')
  assert.equal(page.data.focusLabel, '已到点')
  assert.equal(page.data.title, '刚刚收到')
  await press(page, 'Enter')
  assert.equal(page.data.counter, '1 / 2')
  await press(page, 'ArrowDown')
  assert.equal(page.data.title, '早上发资料')
  // Delivered items have no separate detail or cancellation screen.
  await press(page, 'Enter')
  assert.equal(page.data.focusLabel, '已到点')
  await press(page, 'ArrowDown')
  assert.equal(page.data.focusLabel, '全部提醒')
  assert.equal(page.data.title, '早上发资料')
  assert.equal(app.host.closes, 0)
  assert.equal(await press(page, 'Backspace'), false)
  assert.deepEqual(app.host, { defaultBacks: 1, closes: 0 })
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)
  assert.deepEqual(app.spoken, [])
})

test('a speech timeout or an explicitly dismissed recording cannot create a reminder from a late result', async t => {
  const utterance = '半小时后提醒我收音响'
  const voice = voiceHost(t, { [utterance]: ['create_reminder', { content: '收音响', delaySeconds: 1800 }] })
  const app = glasses()
  const { page } = app.launch({ ...emptyVoiceLaunch, content: '收音响' })
  await until(() => voice.microphones.length === 1, 'a host command with an explicit item must listen for its missing time')
  const initial = voice.microphones[0]
  const staleResult = initial.onresult
  initial.result([['半小时后', false]])
  assert.equal(page.data.voiceTranscript, '半小时后')
  initial.onerror?.({ error: 'no-speech' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.voiceState, '')
  assert.equal(page.data.voiceTranscript, '')
  assert.equal(page.data.voiceCaption, '')
  assert.equal(app.calls('prepare').length, 0)
  // An explicitly spoken wake starts a new turn after a host no-speech timeout.
  page.onVoiceWakeup({ preventDefault() {} })
  await until(() => voice.microphones.length === 2, 'voice wakeup did not start a fresh mic after timeout')
  const dropped = voice.microphones[1]
  const droppedResult = dropped.onresult
  dropped.result([['别用上一句', false]])
  await press(page, 'Backspace')
  for (const stale of [staleResult, droppedResult]) {
    stale?.({ resultIndex: 0, results: [Object.assign([{ transcript: utterance }], { isFinal: true })] })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.voiceTranscript, '')
  assert.equal(page.data.voiceCaption, '')
  assert.equal(page.data.voiceState, '')
  assert.deepEqual(voice.heard, [])
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
})

test('cancelling during interpretation removes the overlay, preserves selection and ignores a late model result', async t => {
  const utterance = '两分钟后提醒我查看充电器'
  const next = '看看现在还有哪些提醒'
  const interpretation = Promise.withResolvers()
  const voice = voiceHost(t, { [utterance]: interpretation.promise, [next]: ['list_reminders', { view: 'upcoming' }] })
  const app = glasses()
  const old = storedReminder('history', '领取话筒', -20, 'sent')
  const pending = storedReminder('queued', '提醒上台', 15)
  for (const row of [old, pending]) app.rows.set(row.id, row)
  const page = await app.open({})
  await press(page, 'ArrowDown')
  assert.equal(page.data.focusLabel, '提醒记录')
  page.onVoiceWakeup({ keyword: 'clickAiAssist', preventDefault() {} })
  voice.microphones[0].say(utterance)
  await until(() => voice.heard.includes(utterance), 'the model must be waiting for the first interpretation')
  assert.equal(page.data.voiceState, '识别中')
  assert.equal(page.data.voiceTranscript, utterance)
  assert.equal(await press(page, 'Backspace'), true)
  assert.equal(page.data.voiceState, '')
  assert.equal(page.data.voiceTranscript, '')
  assert.equal(page.data.voiceCaption, '')
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(page.data.title, old.content)
  assert.ok(voice.models[0].destroyed)

  page.onVoiceWakeup({ preventDefault() {} })
  const mic = voice.microphones[1]
  mic.result([['看看现在', false]])
  interpretation.resolve(['create_reminder', { content: '查看充电器', delaySeconds: 120 }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.voiceState, '聆听中')
  assert.equal(page.data.voiceTranscript, '看看现在')
  mic.say(next)
  await until(() => !page.data.busy && page.data.title === pending.content, 'the newer request must win')
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)
})

test('empty and interim-only recognition ends leave the previous list visible without interpreting a command', async t => {
  const voice = voiceHost(t)
  const app = glasses()
  const page = await app.open({})
  for (const partial of ['', '十分钟后提']) {
    page.onVoiceWakeup({ preventDefault() {} })
    const mic = voice.microphones.at(-1)
    if (partial) mic.result([[partial, false]])
    mic.onend()
    assert.equal(page.data.voiceState, '')
    assert.equal(page.data.voiceTranscript, '')
    assert.equal(page.data.voiceCaption, '')
    assert.equal(page.data.focusLabel, '待提醒')
  }
  assert.deepEqual(voice.heard, [])
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
})

test('a hidden page discards late speech callbacks and returning to it quietly refreshes the same home', async t => {
  const utterance = '三分钟后提醒我取杯子'
  const voice = voiceHost(t, { [utterance]: ['create_reminder', { content: '取杯子', delaySeconds: 180 }] })
  const app = glasses()
  const page = await app.open({})
  page.onVoiceWakeup({ preventDefault() {} })
  const [mic] = voice.microphones
  mic.result([['三分钟', false]])
  const lateResult = mic.onresult
  const lateEnd = mic.onend
  page.onHide()
  assert.equal(page.data.voiceTranscript, '')
  assert.equal(page.data.voiceCaption, '')
  assert.equal(page.data.voiceState, '')
  const actual = storedReminder('arrived-while-hidden', '拿移动电源', 3)
  app.rows.set(actual.id, actual)
  page.onShow()
  lateResult({ resultIndex: 0, results: [Object.assign([{ transcript: utterance }], { isFinal: true })] })
  lateEnd()
  await until(() => !page.data.busy && page.data.title === actual.content, 'resume must show the latest cloud item')
  assert.equal(page.data.voiceTranscript, '')
  assert.equal(page.data.voiceCaption, '')
  assert.deepEqual(voice.heard, [])
  assert.equal(voice.microphones.length, 1)
  assert.deepEqual(app.spoken, [])
  assert.equal(app.calls('prepare').length, 0)
  assert.equal(app.calls('schedule').length, 0)
})

test('showing the same page without a new command always leaves history or cancellation for the quiet upcoming home', async t => {
  const advance = inputClock(t)
  const voice = voiceHost(t)
  const app = glasses()
  const pending = storedReminder('upcoming', '签到', 10)
  const sent = storedReminder('delivered', '领取资料', -20, 'sent')
  app.rows.set(pending.id, pending)
  app.rows.set(sent.id, sent)
  const page = await app.open({})

  async function reopen() {
    const reads = app.calls('list').length
    page.onHide()
    page.onShow()
    await until(() => !page.data.busy && app.calls('list').length > reads, 'onShow must read the current account’s reminders')
    assert.equal(page.data.section, '待提醒')
    assert.equal(page.data.focusLabel, '待提醒')
    assert.equal(page.data.title, pending.content)
    assert.equal(app.host.closes, 0)
    assert.deepEqual(voice.microphones, [])
    assert.deepEqual(app.spoken, [])
    assert.equal(app.calls('prepare').length, 0)
    assert.equal(app.calls('schedule').length, 0)
    assert.equal(app.calls('cancel').length, 0)
  }

  await press(page, 'ArrowDown')
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(page.data.title, sent.content)
  await reopen()
  advance(650)
  await press(page, 'Enter')
  await press(page, 'Enter')
  assert.equal(page.data.focusLabel, '保留提醒')
  await reopen()
  assert.equal(pending.status, 'queued')
})

for (const phase of ['ready', 'reading profile', 'reading list']) {
  test('native Backspace exits the root while ' + phase + ' without a redundant fallback close or refresh', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const app = glasses()
    const row = storedReminder('latest', '核对会场时间', 10)
    app.rows.set(row.id, row)
    const gate = Promise.withResolvers()
    if (phase === 'reading profile') app.connection.profileGate = gate
    if (phase === 'reading list') app.connection.listGate = gate
    const { page, ready, renders } = app.launch({})
    if (phase === 'ready') await ready
    else await new Promise(resolve => setImmediate(resolve))
    if (phase === 'reading profile') assert.equal(app.connection.profileReads, 1)
    if (phase === 'reading list') assert.equal(app.calls('list').length, 1)
    const renderCount = renders.length
    const listReads = app.calls('list').length
    assert.equal(keyUp(page, 'Backspace'), false)
    assert.deepEqual(app.host, { defaultBacks: 1, closes: 0 })
    page.onShow()
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(1000)
    assert.deepEqual(app.host, { defaultBacks: 1, closes: 0 })
    assert.equal(app.connection.profileReads, 1)
    assert.equal(app.calls('list').length, listReads)
    assert.deepEqual(renders.slice(renderCount).filter(update => 'title' in update || update.busy === true || update.opening === true), [],
      'closing must never repaint the startup or render a late response')
    assert.equal(app.calls('schedule').length, 0)
    assert.equal(app.calls('cancel').length, 0)
    assert.deepEqual(app.spoken, [])
  })
}

test('if native Backspace gets no lifecycle response, window.close runs once after 350 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = glasses({ honorsDefaultBack: false })
  const page = await app.open({})
  const reads = app.calls('list').length
  assert.equal(keyUp(page, 'Backspace'), false)
  assert.deepEqual(app.host, { defaultBacks: 1, closes: 0 })
  t.mock.timers.tick(349)
  assert.equal(app.host.closes, 0)
  assert.equal(keyUp(page, 'Backspace'), true)
  keyUp(page, 'Enter')
  page.activate({ type: 'tap' })
  page.onShow()
  t.mock.timers.tick(1)
  assert.equal(app.host.closes, 1)
  assert.equal(keyUp(page, 'Backspace'), false, 'a new intentional Backspace can retry the native default after the fallback')
  page.onHide()
  page.onUnload()
  page.onShow()
  t.mock.timers.tick(1000)
  assert.deepEqual(app.host, { defaultBacks: 2, closes: 1 })
  assert.equal(app.calls('list').length, reads)
  assert.equal(app.connection.profileReads, 1)
  assert.equal(app.calls('cancel').length, 0)
  assert.equal(app.calls('schedule').length, 0)
})

for (const lifecycle of ['onHide', 'onUnload']) {
  test('even a delayed ' + lifecycle + ' alone cancels the pending window.close fallback', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const app = glasses({ honorsDefaultBack: false })
    const page = await app.open({})
    assert.equal(keyUp(page, 'Backspace'), false)
    t.mock.timers.tick(349)
    page[lifecycle]()
    t.mock.timers.tick(1000)
    assert.deepEqual(app.host, { defaultBacks: 1, closes: 0 })
  })
}

test('a normal hide with no pending close timer is safe on a host that rejects missing timer handles', async t => {
  const app = glasses()
  const page = await app.open({})
  const invalid = []
  const clear = globalThis.clearTimeout
  t.mock.method(globalThis, 'clearTimeout', handle => {
    if (handle == null) {
      invalid.push(handle)
      throw Error('timer handle required')
    }
    clear(handle)
  })
  page.onHide()
  const reads = app.calls('list').length
  page.onShow()
  await until(() => !page.data.busy && app.calls('list').length > reads, 'a regular hide must allow a later refresh')
  assert.deepEqual(invalid, [])
  assert.deepEqual(app.host, { defaultBacks: 0, closes: 0 })
})

test('a host can reuse a hidden page for a new account after exit, but cannot resume an unloaded page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = glasses({ honorsDefaultBack: false })
  const alice = storedReminder('old-user', '领取个人资料', 5)
  const bob = { ...storedReminder('new-user', '归还遥控器', 10), accountId: 'bob' }
  const history = { ...storedReminder('new-history', '买两节电池', -10, 'sent'), accountId: 'bob' }
  for (const row of [alice, bob, history]) app.rows.set(row.id, row)
  const { page, ready, renders } = app.launch({})
  await ready
  assert.equal(page.data.title, alice.content)
  assert.equal(keyUp(page, 'Backspace'), false)
  t.mock.timers.tick(350)
  assert.equal(app.host.closes, 1)
  page.onHide()

  app.connection.accountId = 'bob'
  const profile = app.connection.profileGate = Promise.withResolvers()
  const list = app.connection.listGate = Promise.withResolvers()
  const firstNewRender = renders.length
  page.onShow()
  assert.notEqual(page.data.title, alice.content, 'hide-only reuse must clear the previous account before awaiting its replacement')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.connection.profileReads, 2)
  profile.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.calls('list').at(-1).accountId, 'bob')
  assert.notEqual(page.data.title, alice.content)
  list.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.title, bob.content)
  assert.equal(page.data.focusLabel, '待提醒')
  assert.equal(await press(page, 'ArrowDown'), true)
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(page.data.title, history.content)
  assert.ok(!JSON.stringify(renders.slice(firstNewRender)).includes(alice.content))
  assert.deepEqual(app.spoken, [])
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)

  page.onUnload()
  const finalRender = renders.length
  page.onShow()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.connection.profileReads, 2)
  assert.equal(app.calls('list').length, 2)
  assert.equal(renders.length, finalRender)
})

test('clicking a pending row asks about that row in place and only an explicit confirmation cancels it', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const first = storedReminder('a', '去取快递', 10)
  const second = storedReminder('b', '去取快递', 20)
  app.rows.set(first.id, first)
  app.rows.set(second.id, second)
  for (const cancel of [false, true]) {
    const page = await app.open({})
    advance(650)
    await press(page, 'Enter')
    await press(page, 'ArrowDown')
    assert.equal(page.data.counter, '2 / 2')
    await press(page, 'Enter')
    assert.equal(page.data.focusLabel, '保留提醒')
    assert.equal(page.data.title, second.content)
    assert.equal(app.calls('cancel').length, 0)
    if (cancel) {
      // Preserve the selected id even if a new, earlier reminder shifts the visible order.
      app.rows.set('earlier', storedReminder('earlier', first.content, 5))
      await choose(page, '确认取消')
    } else {
      await press(page, 'Enter')
      assert.equal(app.calls('cancel').length, 0)
      assert.equal(second.status, 'queued')
    }
  }
  assert.deepEqual(app.calls('cancel'), [{ op: 'cancel', accountId: 'alice', id: second.id }])
  assert.equal(first.status, 'queued')
  assert.equal(second.status, 'cancelled')
  assert.equal(app.calls('schedule').length, 0)
  assert.deepEqual(app.spoken, [])
})

test('back unwinds speech, cancellation and the selected reminder one step at a time', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const voice = voiceHost(t)
  for (const row of [storedReminder('first', '整理会场', 10), storedReminder('second', '送还麦克风', 20)]) {
    app.rows.set(row.id, row)
  }
  const page = await app.open({})
  advance(650)
  await press(page, 'Enter')
  await press(page, 'ArrowDown')
  assert.equal(page.data.counter, '2 / 2')
  await press(page, 'Enter')
  assert.equal(page.data.focusLabel, '保留提醒')
  page.onVoiceWakeup({ preventDefault() {} })
  voice.microphones[0].result([['我想', false]])
  assert.equal(await press(page, 'Backspace'), true)
  assert.equal(page.data.voiceState, '')
  assert.equal(page.data.focusLabel, '保留提醒')
  assert.equal(app.host.closes, 0)
  assert.equal(await press(page, 'Backspace'), true)
  assert.equal(page.data.section, '待提醒')
  assert.equal(page.data.title, '送还麦克风')
  assert.equal(page.data.counter, '2 / 2')
  assert.equal(app.host.closes, 0)
  assert.equal(app.calls('cancel').length, 0)
  assert.equal(await press(page, 'Backspace'), true)
  assert.equal(page.data.focusLabel, '待提醒')
  assert.equal(app.host.closes, 0)
  assert.equal(await press(page, 'Backspace'), false)
  assert.deepEqual(app.host, { defaultBacks: 1, closes: 0 })
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)
})

for (const order of [['key', 'tap'], ['tap', 'key']]) {
  test('one gesture reported as ' + order.join(' then ') + ' activates the focused reminder only once', async t => {
    const advance = inputClock(t)
    const app = glasses()
    const row = storedReminder('primary', '领取物料', 10)
    app.rows.set(row.id, row)
    const page = await app.open({})
    const loadedLists = app.calls('list').length
    advance(650)
    async function deliver(source) {
      if (source === 'key') assert.equal(keyUp(page, 'Enter'), true)
      else page.activate({ type: 'tap' })
      // Let the first list read finish before the alternate host event arrives.
      await new Promise(resolve => setImmediate(resolve))
    }
    await deliver(order[0])
    assert.equal(page.data.counter, '1 / 1')
    assert.equal(page.data.primaryText, '取消这条')
    assert.equal(app.calls('list').length, loadedLists, 'browsing must reuse the rows already read on the home screen')
    advance(30)
    await deliver(order[1])
    assert.equal(page.data.section, '待提醒')
    assert.equal(page.data.primaryText, '取消这条', 'a duplicate event must not advance to confirmation')
    advance(1000)
    await deliver(order[1])
    assert.equal(page.data.focusLabel, '保留提醒', 'a separate tap may open confirmation')
    assert.equal(app.calls('cancel').length, 0)
    assert.equal(app.host.closes, 0)
  })
}

test('two independent Enter key events can advance a cached category and its item without waiting for tap debounce', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const row = storedReminder('scheduled', '带上钥匙', 8)
  app.rows.set(row.id, row)
  const page = await app.open({})
  advance(650)
  await press(page, 'Enter')
  assert.equal(page.data.primaryText, '取消这条')
  advance(30)
  await press(page, 'Enter')
  assert.equal(page.data.focusLabel, '保留提醒')
  assert.equal(app.calls('cancel').length, 0)
})

test('a queued reminder in history can be read there without selecting it for cancellation', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const row = storedReminder('still-queued', '准备讲稿', -1, 'queued')
  app.rows.set(row.id, row)
  const page = await app.open({})
  advance(650)
  await choose(page, '提醒记录')
  assert.equal(page.data.title, row.content)
  await press(page, 'Enter')
  assert.equal(page.data.focusLabel, '提醒记录')
  assert.equal(app.host.closes, 0)
  assert.equal(app.calls('cancel').length, 0)
  assert.equal(row.status, 'queued')
})

test('one registered full-screen layout displays the upcoming reminder as the initial cloud read completes', async () => {
  const appJson = JSON.parse(readFileSync(new URL('./src/app.json', import.meta.url), 'utf8'))
  assert.equal(appJson.entryPagePath, 'pages/index/index')
  assert.deepEqual(appJson.pages, [appJson.entryPagePath])
  const source = readFileSync(new URL(pageUrl), 'utf8')
  const pageDefinition = source.match(/<script def>([\s\S]*?)<\/script>/)[1]
  const definition = JSON.parse(pageDefinition)
  assert.equal(definition.target, '_blank')
  assert.equal(definition.schema, undefined, 'the full-screen entry must not advertise a conversation tool')
  assert.equal(definition.description, undefined)
  const template = source.match(/<page>([\s\S]*?)<\/page>/)[1]
  const ancestors = []
  let roots = 0, titles = 0, captions = 0
  const voiceLayer = /ink:if="\{\{\s*voiceState\s*\}\}"/
  for (const [token] of template.matchAll(/<view\b[^>]*>|<\/view>|\{\{\s*(?:title|voiceCaption)\s*\}\}/g)) {
    if (token.startsWith('<view')) {
      if (!ancestors.length) roots++
      ancestors.push(token)
    } else if (token === '</view>') ancestors.pop()
    else if (token.includes('voiceCaption')) {
      captions++
      assert.match(ancestors.join(' '), voiceLayer, 'live text must be rendered inside the voice overlay')
    } else {
      titles++
      assert.doesNotMatch(ancestors.join(' '), /\bbooting\b/, 'the main title must stay visible during startup')
      assert.doesNotMatch(ancestors.join(' '), voiceLayer, 'the reminder underneath must remain independent of the overlay')
    }
  }
  assert.equal(roots, 1, 'all page states use one root view')
  assert.equal(titles, 1, 'all page states share the same title')
  assert.equal(captions, 1, 'the listening and interpreting overlay shares one caption')
  assert.match(template, /信风提醒/)
  const app = glasses()
  const profileGate = app.connection.profileGate = Promise.withResolvers()
  const listGate = app.connection.listGate = Promise.withResolvers()
  const pending = storedReminder('pending', '拿会议资料', 15)
  app.rows.set(pending.id, pending)
  const { page, ready } = app.launch({})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.calls('list').length, 0)
  profileGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.calls('list').length, 1)
  assert.deepEqual(app.spoken, [])
  listGate.resolve()
  await ready
  assert.equal(page.data.focusLabel, '待提醒')
  assert.equal(page.data.title, pending.content)
  assert.deepEqual(app.spoken, [])
})

test('an account timeout remains on the same home and a successful retry restores the upcoming category', async t => {
  const advance = inputClock(t)
  const app = glasses()
  const profileGate = app.connection.profileGate = Promise.withResolvers()
  const { page, ready } = app.launch({})
  await new Promise(resolve => setImmediate(resolve))
  profileGate.reject(Error('account_profile_timeout'))
  await ready
  assert.match(page.data.detail + page.data.title, /超时/)
  app.connection.profileGate = null
  advance(650)
  await choose(page, '重新读取')
  assert.match(page.data.title, /没有待提醒/)
  assert.equal(page.data.focusLabel, '待提醒')
  assert.equal(app.calls('list').length, 1)

  setWorkflowReady(false)
  t.after(() => setWorkflowReady(true))
  const unconfigured = glasses()
  const blocked = await unconfigured.open({})
  assert.match(blocked.data.title, /工作流/)
  assert.equal(unconfigured.calls('list').length, 0)
  assert.equal(await press(blocked, 'Backspace'), false)
  assert.deepEqual(unconfigured.host, { defaultBacks: 1, closes: 0 })
})

test('a late history response from a closed page cannot speak or replace the current home selection', async () => {
  const app = glasses()
  const past = storedReminder('past', '之前的事项', -1, 'sent')
  const current = storedReminder('now', '接下来的事项', 30)
  app.rows.set(past.id, past)
  app.rows.set(current.id, current)
  const listGate = app.connection.listGate = Promise.withResolvers()
  app.launch({ action: 'history' })
  await until(() => app.calls('list').length === 1, 'history must begin reading')
  const visible = await app.open({})
  assert.equal(visible.data.title, current.content)
  listGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(visible.data.title, current.content)
  assert.equal(visible.data.focusLabel, '待提醒')
  assert.deepEqual(app.spoken, [])
  assert.equal(app.calls('schedule').length, 0)
  assert.equal(app.calls('cancel').length, 0)
})
