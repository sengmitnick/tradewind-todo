// SpeechRecognition.start must run synchronously inside the wake or tap handler.
export function recognizeSpeech(onText, onError) {
  if (typeof SpeechRecognition === 'undefined') throw Error('当前环境无法录音，可在乐奇对话中使用信风提醒。')
  const recognition = new SpeechRecognition()
  recognition.lang = 'zh-CN'
  recognition.continuous = false
  recognition.interimResults = false
  let timer
  const close = () => {
    clearTimeout(timer)
    recognition.onresult = recognition.onend = recognition.onerror = null
    try { recognition.abort() } catch {}
  }
  const fail = message => { close(); onError(message) }
  recognition.onresult = event => {
    const parts = []
    for (const result of Array.from(event.results || [])) {
      if (result.isFinal && result[0]?.transcript) parts.push(result[0].transcript)
    }
    const text = parts.join('').trim()
    if (text) { close(); onText(text) }
  }
  recognition.onend = () => fail('没有听清，请再说一次。')
  recognition.onerror = event => fail(event.error === 'not-allowed' ? '请在 Rokid 中允许麦克风，再单击说话。' : '语音识别失败，请再说一次。')
  timer = setTimeout(() => fail('没有听到指令，请再说一次。'), 15000)
  try { recognition.start() } catch { close(); throw Error('无法打开麦克风，请检查录音权限。') }
  return close
}

const actions = new Set(['upcoming', 'history', 'overdue', 'all', 'read', 'create', 'cancel'])
const prompt = [
  '你是眼镜提醒界面的意图解析器。输出单个JSON对象。未知意图用 {"action":"unknown"}。',
  'action 只能为 create（设置提醒或补充创建信息）、upcoming（还没提醒）、overdue（过期、已经到点）、history（历史记录）、all（全部已有）、read（读第几条）、cancel（选择要取消的提醒）。',
  '创建和取消时 content 只包含用户说的事项或关键词。创建的相对时间转为正整数 delaySeconds，绝对日期时间使用含时区、秒的 ISO 8601 sendAt。两者选一。未说时间或事项就省略，不要猜。',
  '当前界面为 matches 表示正在选择要取消的提醒，此时只回答序号就是 cancel 和 index；在普通列表只回答序号表示 read 和 index。',
  '只说日期范围时传 date=today、tomorrow 或 YYYY-MM-DD；提到第几条传从1开始的整数 index。不得产生不存在的记录、id或其他字段。当前界面和时间会作为上下文提供。',
].join('\n')

export async function parseSpeech(text, stage, { current, onSession }) {
  const phrase = text.trim().replace(/[，。？！、,.?!\s]/g, '')
  const ordinal = /^第([1-9]\d*|[一二两三四五六七八九十])[条个项](提醒)?$/.exec(phrase)
  if (ordinal) {
    const index = ordinal[1] === '两' ? 2 : Number(ordinal[1]) || '一二三四五六七八九十'.indexOf(ordinal[1]) + 1
    return { action: stage === 'matches' ? 'cancel' : 'read', index }
  }
  if (/^(读|听|查看)?下(一)?条(提醒)?$/.test(phrase)) return { action: 'next' }
  if (/^(读|听|查看)?上(一)?条(提醒)?$/.test(phrase)) return { action: 'previous' }
  if (stage === 'confirm' && /^(确认|确定|是的)$/.test(phrase)) return { action: 'confirmCancel' }
  if (/^(确认取消|确定取消)(这条提醒|提醒)?$/.test(phrase)) return { action: 'confirmCancel' }
  if (/^(保留(原?提醒)?|算了|不用取消|不取消|不要取消)$/.test(phrase)) return { action: 'dismiss' }
  if (/^(放弃|停止)(上次|原|这次)?(预约(的)?)?重试$/.test(phrase)) return { action: 'abandonRetry' }
  if (/^(重试|再试一次|重试(上次|原)预约)$/.test(phrase)) return { action: 'retry' }

  if (typeof LanguageModel === 'undefined' || await LanguageModel.availability() !== 'available') {
    throw Error('当前环境的语义识别不可用，可在乐奇对话中说「用信风提醒……」。')
  }
  if (!current()) return
  const session = await LanguageModel.create({ initialPrompts: [{ role: 'system', content: prompt }] })
  onSession(session)
  try {
    if (!current()) return
    const input = JSON.stringify({ currentTime: new Date().toString(), currentScreen: stage, utterance: text })
    const reply = await session.prompt(input)
    let result
    try { result = JSON.parse(String(reply).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch {}
    if (!result || !actions.has(result.action)) throw Error('可以说出提醒事项和时间，或询问、取消已有提醒。')
    const command = { action: result.action }
    for (const key of ['content', 'sendAt', 'date']) {
      if (typeof result[key] === 'string' && result[key].trim()) command[key] = result[key].trim()
    }
    for (const key of ['delaySeconds', 'index']) {
      if (result[key] != null) {
        if (!Number.isSafeInteger(result[key]) || result[key] < 1) throw Error('请再说一遍时间或序号。')
        command[key] = result[key]
      }
    }
    return command
  } finally {
    onSession(null)
    try { session.destroy() } catch {}
  }
}
