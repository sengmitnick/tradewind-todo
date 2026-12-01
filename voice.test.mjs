import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const sdkUrl = 'data:text/javascript,' + encodeURIComponent(`
  export const sdk = {};
  export class SpeechRecognition { constructor() { return sdk.microphone(); } }
  export const LanguageModel = {
    availability: () => sdk.availability(),
    create: options => sdk.create(options),
  };
`)
const { sdk } = await import(sdkUrl)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (['speech', 'language-model'].includes(specifier)) return { url: sdkUrl, shortCircuit: true }
    return next(specifier, context)
  },
})
let recognizeSpeech, parseSpeech
try { ({ recognizeSpeech, parseSpeech } = await import('./src/lib/voice.js')) } finally { hooks.deregister() }

function microphone() {
  const mic = { starts: 0, aborts: 0, start() { this.starts++ }, stop() { this.onend?.() }, abort() { this.aborts++ } }
  sdk.microphone = () => mic
  return mic
}
function result(transcript, isFinal) { return { results: [{ 0: { transcript }, isFinal }] } }

test('a wake starts one recognition synchronously, a normal end delivers the last final transcript once', () => {
  const mic = microphone()
  const heard = [], partials = []
  const cancel = recognizeSpeech(text => heard.push(text), assert.fail, text => partials.push(text))
  assert.equal(mic.starts, 1)
  cancel.refresh()
  assert.equal(mic.starts, 1)
  mic.onresult(result('查一下', false))
  mic.onresult(result('查一下过期提醒', true))
  assert.deepEqual(heard, [])
  const oldEnd = mic.onend
  cancel.finish()
  oldEnd()
  cancel()
  assert.deepEqual(heard, ['查一下过期提醒'])
  assert.deepEqual(partials, ['查一下', '查一下过期提醒'])
  assert.equal(mic.aborts, 1)
})

test('native timers reject null handles; a failed start, cancellation and interim-only end still clean up', () => {
  const clear = globalThis.clearTimeout
  globalThis.clearTimeout = timer => { assert.notEqual(timer, undefined); assert.notEqual(timer, null); clear(timer) }
  try {
    const denied = microphone()
    denied.start = () => { throw Error('InvalidStateError') }
    assert.throws(() => recognizeSpeech(assert.fail, assert.fail), /麦克风/)
    assert.equal(denied.aborts, 1)
    const mic = microphone()
    const errors = []
    const cancel = recognizeSpeech(assert.fail, error => errors.push(error))
    cancel.refresh()
    mic.onresult(result('十分钟后提醒我', false))
    mic.onend()
    cancel()
    assert.equal(mic.aborts, 1)
    assert.equal(errors.length, 1)
  } finally { globalThis.clearTimeout = clear }
})

test('cancelling, denied permission and a no-speech end release the mic and never deliver a transcript', () => {
  for (const reason of ['cancel', 'denied', 'no speech']) {
    const mic = microphone()
    const errors = []
    const cancel = recognizeSpeech(assert.fail, message => errors.push(message))
    const oldResult = mic.onresult, oldEnd = mic.onend
    if (reason === 'cancel') {
      mic.onresult(result('五分钟以后提醒我', true))
      cancel()
    } else if (reason === 'denied') mic.onerror({ error: 'not-allowed' })
    else mic.onend()
    oldResult(result('迟到的消息', true))
    oldEnd()
    assert.equal(mic.aborts, 1)
    assert.equal(errors.length, reason === 'cancel' ? 0 : 1)
    if (reason === 'denied') assert.match(errors[0], /麦克风/)
  }
})

const current = () => true
function interpreter(run) {
  let releases = 0
  sdk.availability = async () => 'available'
  sdk.create = async options => {
    let listener
    return {
      addEventListener(_name, fn) { listener = fn },
      removeEventListener(_name, fn) { if (fn === listener) listener = undefined },
      prompt(input) {
        return run({
          ...JSON.parse(input), tools: options.tools,
          emit(functionName, args, index = 0) {
            listener?.({ toolType: 'function', isComplete: true, functionName, arguments: args, index })
          },
        })
      },
      destroy() { releases++ },
    }
  }
  return () => releases
}

test('completed list and create tool calls yield distinct intentions even when the provider emits them after prompt', async () => {
  const releases = interpreter(({ utterance, tools, emit }) => {
    assert.ok(tools.some(item => item.function.name === 'list_reminders'))
    setTimeout(() => {
      if (utterance.includes('哪些')) emit('list_reminders', { view: 'upcoming', date: 'today' })
      else emit('create_reminder', { delaySeconds: 600, content: '喝水' })
    }, 0)
    return ''
  })
  const context = { current, onSession() {} }
  assert.deepEqual(await parseSpeech('今天有哪些提醒？', 'home', context), { action: 'upcoming', date: 'today' })
  assert.deepEqual(await parseSpeech('十分钟之后提醒我喝水', 'home', context), { action: 'create', delaySeconds: 600, content: '喝水' })
  assert.equal(releases(), 2)
})

test('only a single valid action can run; text claims, ambiguous calls, extra fields and out-of-context confirmation fail closed', async () => {
  const context = { current, onSession() {} }
  const valid = JSON.stringify({ action: 'create', content: '取快递', delaySeconds: 60 })
  for (const run of [
    () => '已经帮你预约了。',
    ({ emit }) => { emit('list_reminders', { view: 'upcoming' }); emit('create_reminder', { content: '不应执行' }, 1); return valid },
    ({ emit }) => { emit('create_reminder', { content: '不应执行', unexpected: 1 }); return valid },
    () => JSON.stringify({ action: 'create', delaySeconds: 30, sendAt: '2030-01-01T12:00:00Z' }),
    () => JSON.stringify({ action: 'create', delaySeconds: -5 }),
    () => JSON.stringify({ action: 'confirmCancel' }),
  ]) {
    const releases = interpreter(run)
    await assert.rejects(parseSpeech('查一下', 'home', context))
    assert.equal(releases(), 1)
  }
})

test('hosts without tool support still accept validated legacy JSON intent, and cancellation discards late replies', async () => {
  const releases = interpreter(() => JSON.stringify({ action: 'history' }))
  const create = sdk.create
  sdk.create = async options => {
    if (options.tools) throw Error('tools unavailable')
    return create(options)
  }
  assert.deepEqual(await parseSpeech('查历史', 'home', { current, onSession() {} }), { action: 'history' })
  assert.equal(releases(), 1)

  let active = true
  const late = interpreter(() => { active = false; return JSON.stringify({ action: 'create', content: '取快递' }) })
  assert.equal(await parseSpeech('取快递', 'draft', { current: () => active, onSession() {} }), undefined)
  assert.equal(late(), 1)
})

test('explicit list and confirmation shortcuts still work when the host model is unavailable', async () => {
  sdk.availability = assert.fail
  const context = { current, onSession: assert.fail }
  assert.deepEqual(await parseSpeech('下一条', 'pending', context), { action: 'next' })
  assert.deepEqual(await parseSpeech('第二条', 'matches', context), { action: 'cancel', index: 2 })
  assert.deepEqual(await parseSpeech('确认取消', 'confirm', context), { action: 'confirmCancel' })
  assert.deepEqual(await parseSpeech('不取消', 'confirm', context), { action: 'dismiss' })
  assert.deepEqual(await parseSpeech('重试', 'retry', context), { action: 'retry' })
  interpreter(() => JSON.stringify({ action: 'confirmCancel' }))
  await assert.rejects(parseSpeech('我再想想', 'confirm', { current, onSession() {} }), /可以说/)
})
