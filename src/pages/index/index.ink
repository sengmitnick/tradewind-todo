<script def>
{
  "navigationBarTitleText": "信风提醒",
  "target": "_blank",
  "description": "打开信风提醒的全屏首页。用户可以滑动镜腿、单击选择，也可以说出要创建、查询或取消的提醒。",
  "schema": {"data": {"type": "object", "properties": {
    "action": {"type":"string","enum":["create","upcoming","history","overdue","all","read","next","previous","cancel","confirmCancel","dismiss","retry","abandonRetry"],"description":"创建提醒、查询待提醒、查看提醒记录、查看已经到点、查看全部、按序号朗读、读下一条、读上一条、选择要取消的提醒、明确确认取消、放弃取消、重试上次创建或明确放弃原预约的本机重试。只在用户明确说确认取消时传 confirmCancel。"},
    "content": {"type":"string","description":"创建的提醒原文，或取消时用户说的事项关键词。只传入用户提供的文字。"},
    "delaySeconds": {"type":"integer","description":"用户说的相对时间，单位秒，如半小时为1800，限创建使用。"},
    "sendAt": {"type":"string","description":"含时区的 ISO 8601 绝对提醒时间，用于创建或精确匹配要取消的提醒。"},
    "date": {"type":"string","description":"查询或取消的本地日期，YYYY-MM-DD、today 或 tomorrow；未限制日期时省略。"},
    "index": {"type":"integer","minimum":1,"description":"用户在上一份列表中点名的序号，如第二条传2。"}
  }}}
}
</script>

<script setup>
import wx from 'wx'
import { createOpenAPI } from 'open'
import { debugProfile, workflowAgentId, workflowReady } from '../../lib/config.js'
import { createWorkflowInvoker, newLocalId } from '../../lib/workflow.js'
import { reminderSession, absoluteTime, hasPendingTicket, submitTask } from '../../lib/todo.js'
import { recognizeSpeech, parseSpeech } from '../../lib/voice.js'
import { listReminders, viewReminders, findReminders, cancelReminder, statusText } from '../../lib/reminders.js'

const mainMenu = [
  ['new','新建提醒'], ['upcoming','待提醒'], ['history','提醒记录'], ['overdue','已到点'], ['all','全部提醒'],
]
const durations = [1, 5, 10, 30]
const selectHint = '前后滑动选择 · 单击打开 · 双击返回'
const names = { pending: '待提醒', history: '提醒记录', overdue: '已到点', all: '全部提醒', matches: '选择提醒' }
const errors = {
  open_service_timeout: '连接 Rokid 账号服务超时，请重试。',
  account_profile_timeout: '读取 Rokid 账号超时，请重试。',
  workflow_mismatch: '工作流回包不完整，请检查对应分支。',
  workflow_timeout: '暂未收到工作流回复，请重试。',
  workflow_auth_required: '灵珠账号授权未通过，请检查 Rokid 账号的登录和授权状态。',
  workflow_not_visible: '当前账号无法访问这个灵珠智能体，请检查智能体的使用权限。',
  workflow_unpublished: '当前账号无法调用已发布版本，请核对灵珠智能体的发布状态。',
  workflow_unavailable: '当前宿主未提供灵珠调用接口，请检查眼镜和 Rokid AI App 版本。',
  workflow_error: '灵珠执行请求失败，请重试或检查工作流运行记录。',
  incompatible_workflow: '工作流版本不匹配，请重新绑定新版工作流。',
  workflow_empty_reply: '工作流没有返回结果，请重试。',
  workflow_disconnected: '灵珠连接中断，请重试。',
  monthly_quota_exceeded: '本月提醒额度已用完。',
  invalid_content: '提醒内容无效，请重新说出提醒事项。',
  invalid_send_at: '提醒时间无效，请重新说出时间。',
  invalid_account_id: '当前账号信息无效，请检查 Rokid 登录状态。',
  idempotency_conflict: '此次请求和原预约不一致，请先查看记录。',
}
const contextTTL = 5 * 60 * 1000
const stageHints = {
  open: '未能连接 Rokid 账号服务，请重试。',
  profile: '未能读取 Rokid 账号，请重试。',
  session: '未能打开本次提醒会话，请重新打开信风提醒。',
  workflow: '未能取得工作流结果，请重试。',
  display: '提醒列表暂时无法显示，请重新读取。',
}
const pad = n => String(n).padStart(2, '0')
const clock = iso => {
  const d = new Date(iso)
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
}
function localDay(value) {
  if (!value) return ''
  if (value !== 'today' && value !== 'tomorrow') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw Error('请说出要查看的日期。')
    return value
  }
  const d = new Date()
  if (value === 'tomorrow') d.setDate(d.getDate() + 1)
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-')
}
function say(text) {
  try {
    if (typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined') {
      speechSynthesis.speak(new SpeechSynthesisUtterance(text), 'immediate')
    } else wx.speech?.playTTS?.(text)
  } catch {}
}
async function accountStep(work, timeoutError) {
  let timer
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(timeoutError)), 12000)
    })
    return await Promise.race([work, deadline])
  } finally { clearTimeout(timer) }
}
function recent(session) {
  const ctx = session?.interaction
  return ctx?.until > Date.now() ? ctx : {}
}
function remember(session, data) {
  session.interaction = { ...data, until: Date.now() + contextTTL }
}

export default {
  data: { section: '信风提醒', counter: '', title: '正在读取提醒…', detail: '', hint: '', primaryText: '', otherText: '', focusLabel: '', previousChoice: '', nextChoice: '', busy: false,
    booting: true, bootMessage: '正在启动…', signal: 0 },
  onLoad(query = {}) {
    this._sessionAccount = null
    this._conversation = null
    this._command = Object.keys(query).length ? query : { action: 'home' }
    this._epoch = 0
    const configured = !debugProfile && Boolean(workflowAgentId) && workflowReady
    this.setData({ voiceEnabled: configured, booting: configured && this._command.action === 'home' })
    this._view = 'pending'
    this._day = ''
  },
  onShow() {
    this._active = true
    if (this.data.booting && this._pulse == null) {
      this._pulse = setInterval(() => this.setData({ signal: (this.data.signal + 1) % 3 }), 340)
    }
    const query = this._command || { action: this._isHome ? 'home' : 'resume' }
    this._command = null
    this.run(query)
  },
  onHide() { this.suspend() },
  onUnload() { this.suspend() },
  endBoot() {
    if (this._pulse != null) {
      clearInterval(this._pulse)
      this._pulse = null
    }
    if (this.data.booting) this.setData({ booting: false })
  },
  suspend() {
    this.endBoot()
    this._active = false
    this._epoch++
    this._running = false
    this.stopVoice()
    this._rows = []
    this._repeat = null
    this._options = []
    this.setData({ previousChoice: '', nextChoice: '', focusLabel: '', section: '信风提醒', counter: '', title: '正在读取提醒…', detail: '', hint: '', primaryText: '', otherText: '', busy: false })
  },
  card(stage, title, detail = '', primaryText = '', otherText = '', hint = '', section = '信风提醒', counter = '') {
    this._stage = stage
    this._options = []
    this.setData({ section, counter, menuCounter: '', title, detail, primaryText, otherText, hint: hint || (primaryText ? selectHint : ''), notice: '', previousChoice: '', nextChoice: '', focusLabel: '' })
    if (stage !== 'list' && primaryText) {
      const options = [['primary', primaryText]]
      if (otherText) options.push(['secondary', otherText])
      this.menu(options)
    }
  },
  menu(options, focus = 0) {
    this._options = options
    this._focus = Math.max(0, Math.min(focus, options.length - 1))
    this.drawMenu()
  },
  drawMenu() {
    const options = this._options
    const pos = this._focus
    this.setData({
      previousChoice: pos > 0 ? options[pos - 1][1] : '',
      nextChoice: pos + 1 < options.length ? options[pos + 1][1] : '',
      focusLabel: options[pos][1],
      menuCounter: options.length > 3 ? (pos + 1) + ' / ' + options.length : '',
    })
  },
  showHome(title, detail, focus = 0) {
    this.card('home', title, detail, '', '', '前后滑动选择 · 单击打开 · 双击退出')
    this.menu(mainMenu, focus)
  },
  showNew() {
    this._repeat = null
    this.card('new', '新建提醒', '可设置计时，或说出事项和时间。', '', '', selectHint)
    this.menu([['timer','计时提醒'], ['speak','语音自定义']])
  },
  showDurations(focus = 0) {
    this.card('duration', this._repeat?.content || '计时提醒', '多久以后提醒你？', '', '', selectHint)
    this.menu(durations.map(n => [n, n + '分钟后']), focus)
  },
  reviewTimer(minutes) {
    this._minutes = minutes
    const content = this._repeat?.content || minutes + '分钟计时结束'
    this.card('review', content, '确认后 ' + minutes + ' 分钟提醒', '', '', selectHint, '创建提醒')
    this.menu([['submit','确认创建'], ['timing','重新选时间']])
  },
  showDetail() {
    const row = this._rows?.[this._position]
    if (!row) return this.run({action: 'home'})
    this.card('detail', row.content, clock(row.sendAt) + ' · ' + statusText(row), '', '', selectHint, '提醒详情')
    const options = [['repeat','再提醒一次']]
    if (row.canCancel) options.push(['cancel','取消这条'])
    options.push(['list','返回列表'])
    this.menu(options)
  },
  showConnection(stageText) {
    if (this.data.booting) this.setData({ bootMessage: stageText })
    if (this._stage === 'home') this.setData({ detail: stageText })
    else this.card('loading', stageText)
  },
  async run(query = {}, selected = null) {
    if (this._running || !this._active) return
    if (this.data.voiceState) this.stopVoice()
    const epoch = this._epoch = (this._epoch || 0) + 1
    const current = () => this._active && this._epoch === epoch
    const action = query.action || (query.content || query.sendAt || query.delaySeconds != null ? 'create' : 'upcoming')
    this._running = true
    this._isHome = action === 'home'
    if (action === 'home') this.showHome('我的提醒', '正在读取待提醒…')
    else this.card('loading', '正在读取提醒…')
    this.setData({ busy: true })
    this._lastAction = query
    this._lastSelection = selected
    let stage = 'open'
    try {
      if (debugProfile && action !== 'profile') {
        this.card('debug', '账号调试模式', '单击后将当前 Rokid 账号信息写入 Studio 日志。', '打印账号')
        return
      }
      if (!workflowAgentId && !debugProfile) {
        this.card('setup', '尚未配置工作流', '请在 lib/service-config.local.js 填写灵珠智能体 ID。')
        return
      }
      if (!workflowReady && !debugProfile) {
        this.card('setup', '请先绑定新版工作流', '绑定支持查询和取消的新版工作流后，在本地配置启用 reminderWorkflowReady。')
        return
      }
      this.showConnection('正在连接 Rokid 账号服务…')
      const api = await accountStep(createOpenAPI(), 'open_service_timeout')
      if (!current()) return
      stage = 'profile'
      this.showConnection('正在读取 Rokid 账号…')
      const profile = await accountStep(api.account.getProfile(), 'account_profile_timeout')
      const account = profile?.data || profile
      if (!current()) return
      if (debugProfile) {
        console.info('[信风提醒] getProfile ' + JSON.stringify({ accountId: account?.accountId ?? null, userName: account?.userName ?? null,
          code: account?.code ?? null, notification: account?.notification ?? null }))
        this.card('debug', '账号信息已打印', account?.notification || '可在 Studio 调试日志查看。', '再次打印')
        return
      }
      if (typeof account?.accountId !== 'string' || !account.accountId.trim()) {
        this.card('error', '无法读取当前账号', account?.notification || '请在 Rokid AI App 中完成三方服务授权。', '重试')
        return
      }
      const accountId = account.accountId
      stage = 'session'
      const session = reminderSession(workflowAgentId, accountId)
      this.showConnection('正在连接提醒工作流…')
      if (this._sessionAccount !== accountId || !this._conversation) {
        this._sessionAccount = accountId
        this._conversation = newLocalId().replace(/-/g, '').slice(0, 32)
      }
      const callWorkflow = createWorkflowInvoker(api, workflowAgentId, current, this._conversation)
      stage = 'display'
      const invoke = async (op, payload) => {
        stage = 'workflow'
        const reply = await callWorkflow(op, payload)
        stage = 'display'
        return reply
      }
      const ctx = { session, accountId, invoke, current }
      this._account = accountId
      if (action === 'home') {
        const rows = await listReminders({accountId, invoke})
        if (!current()) return
        const pending = viewReminders(rows, 'pending')
        const first = pending[0]
        this._repeat = null
        this._view = 'pending'
        this._day = ''
        this._isHome = true
        remember(session, first ? { ids: [first.id], view: 'pending', position: 0 } : {})
        this.showHome(first ? first.content : '当前没有待提醒事项',
          first ? '最近一条 · ' + clock(first.sendAt) + ' · 共 ' + pending.length + ' 条' : '', this._focus)
        console.info('[信风提醒] home list ready')
        return
      }
      if (action === 'create' && selected) {
        if (selected.accountId && selected.accountId !== accountId) throw Error('当前账号已切换，请重新选择提醒。')
        if (selected.id) {
          const rows = await listReminders({accountId, invoke})
          if (!current()) return
          if (!rows.some(row => row.id === selected.id && row.content === query.content)) {
            throw Error('原提醒已改变，请刷新列表后重新选择。')
          }
        }
      }
      if (action === 'resume') {
        const context = recent(session)
        if (context.cancelId) return await this.cancelIntent('resumeCancel', {}, ctx)
        if (context.draft) return await this.createReminder('create', {}, ctx)
        if (context.candidates) return await this.cancelIntent('resumeSelection', {}, ctx)
        return await this.loadList(ctx, this._view, this._day)
      }
      if (['read', 'next', 'previous'].includes(action)) return await this.readRow(ctx, action, query.index)
      if (action === 'abandonRetry') {
        const pending = session.task
        const notice = pending && !pending.reminderId ? '已放弃本机重试，已发出的预约仍可在记录中查看。' : '本次打开没有待重试的预约，可查看已有提醒。'
        if (pending && !pending.reminderId) session.task = null
        return await this.loadList(ctx, 'pending', '', notice)
      }
      if (action === 'create' || action === 'retry') return await this.createReminder(action, query, ctx)
      if (action === 'cancel' || action === 'confirmCancel') return await this.cancelIntent(action, query, ctx, selected)
      if (action === 'dismiss') {
        const notice = recent(session).cancelId ? '已保留原提醒。' : '已返回待提醒。'
        remember(session, {})
        return await this.loadList(ctx, 'pending', '', notice)
      }
      const view = { upcoming: 'pending', history: 'history', overdue: 'overdue', all: 'all' }[action]
      if (!view) throw Error('请说出要创建、查看或取消的提醒。')
      return await this.loadList(ctx, view, localDay(query.date))
    } catch (error) {
      if (!current()) return
      const code = typeof error?.message === 'string' ? error.message : ''
      const kind = ['TypeError', 'RangeError', 'ReferenceError'].includes(error?.name) ? error.name : 'Error'
      console.warn('[信风提醒] page stage=' + stage + ' kind=' + kind)
      const hint = errors[code] || (/[\u3400-\u9fff]/.test(code) ? code : stageHints[stage])
      if (action === 'home') {
        this.showHome('暂时读不到待提醒', hint, this._focus)
        this.menu([...mainMenu, ['home', '重新读取']], this._focus)
        return
      }
      const retryCreate = this._stage === 'submitting'
      this.card(retryCreate ? 'retry' : 'error', hint, '', '重试', '查看提醒')
      say(hint)
    } finally {
      if (current()) {
        this.endBoot()
        this._running = false
        this.setData({ busy: false })
      }
    }
  },
  async createReminder(action, query, ctx) {
    let task = ctx.session.task
    if (task?.reminderId) task = null
    if (hasPendingTicket(task)) {
      this.card('legacy', '旧版预约待核对', task.content, '查看记录', '放弃原重试', '核对后可说「放弃上次重试」。')
      say('旧版预约可能已经发出。请先查看提醒记录，核对后可说放弃上次重试。')
      return
    }
    if (action === 'create' && task) {
      this.card('retry', '上次预约待确认', task.content, '重试原预约', '查看提醒', '也可核对后说「放弃上次重试」。')
      say('上次预约结果待确认，请说重试，或查看提醒后说放弃上次重试。')
      return
    }
    if (action === 'retry' && !task) return await this.loadList(ctx, 'pending', '', '本次打开没有待重试的预约，可查看已有提醒。')
    if (!task) {
      const old = recent(ctx.session).draft || {}
      const inputContent = typeof query.content === 'string' ? query.content.trim() : ''
      const content = inputContent || old.content || ''
      if ([...content].length > 256) throw Error('提醒内容最多 256 个字，请说得短一些。')
      let sendAt = ''
      if (query.delaySeconds != null && query.delaySeconds !== '') {
        const delay = Number(query.delaySeconds)
        if (query.sendAt || !Number.isSafeInteger(delay) || delay <= 0 || !Number.isFinite(new Date(Date.now() + delay * 1000).getTime())) {
          throw Error('请说出一个有效的未来提醒时间。')
        }
        sendAt = new Date(Date.now() + delay * 1000).toISOString()
      } else {
        sendAt = absoluteTime(query) || ((!inputContent || old.content === content || !old.content) ? old.sendAt : '') || ''
      }
      if (sendAt && Date.parse(sendAt) <= Date.now()) sendAt = ''
      if (!content || !sendAt) {
        remember(ctx.session, { draft: { content, sendAt } })
        const question = !content ? '需要提醒你什么？' : '什么时候提醒你？'
        this.card('draft', question, content || (sendAt ? clock(sendAt) : ''), '说话', '查看提醒', '请用语音补充。', '创建提醒')
        say(question)
        return
      }
      remember(ctx.session, {})
      task = { operationId: newLocalId(), content, sendAt }
      ctx.session.task = task
    }
    this.card('submitting', '正在预约', task.content)
    let confirmed
    const sameTask = () => ctx.session.task?.operationId === task.operationId
    try {
      confirmed = await submitTask({ task, accountId: ctx.accountId, invoke: ctx.invoke,
        save: value => { if (sameTask()) ctx.session.task = value } })
    } catch (error) {
      if (['monthly_quota_exceeded', 'invalid_content', 'invalid_account_id', 'invalid_send_at', 'invalid_request_id'].includes(error?.message)) {
        if (sameTask()) ctx.session.task = null
        if (!ctx.current()) return
        const message = errors[error.message] || '工作流拒绝了本次预约。'
        this.card('rejected', message, task.content, '查看提醒', '', '可以重新说出提醒。')
        say(message)
        return
      }
      throw error
    }
    if (!ctx.current()) return
    const message = '已设好，' + clock(confirmed.sendAt) + '提醒你' + confirmed.content + '。'
    say(message)
    await this.refreshAfterChange(ctx, 'pending', '已预约', confirmed.content, confirmed.reminderId)
  },
  async refreshAfterChange(ctx, view, title, content, focusId) {
    try { await this.loadList(ctx, view, '', title, true, focusId) }
    catch {
      if (ctx.current()) this.card('refresh', title, content, '刷新列表', '提醒记录', '操作已确认，列表暂未刷新。')
    }
  },
  async loadList(ctx, view, day = '', notice = '', quiet = false, focusId) {
    this._view = view
    this._day = day
    const rows = await listReminders({ accountId: ctx.accountId, invoke: ctx.invoke })
    if (!ctx.current()) return
    const items = viewReminders(rows, view, { day })
    this.present(ctx, items, view, notice || (day && day + ' 的提醒'), focusId)
    if (quiet) return
    const lead = notice || (day ? day + '的' : '') + names[view]
    const first = items[0]
    say(first ? lead + '，共' + items.length + '条。' + clock(first.sendAt) + '，' + first.content +
      (view === 'pending' ? '' : '，' + statusText(first)) + (items.length > 1 ? '。可以说下一条。' : '') : lead + '，没有记录。')
  },
  async readRow(ctx, action, index) {
    const previous = recent(ctx.session)
    if (!previous.ids?.length) return await this.loadList(ctx, 'pending')
    const offset = action === 'next' ? 1 : -1
    const pos = action === 'read' ? Number(index) - 1 : (previous.position || 0) + offset
    const rows = await listReminders({ accountId: ctx.accountId, invoke: ctx.invoke })
    if (!ctx.current()) return
    const byId = new Map(rows.map(row => [row.id, row]))
    const snapshot = previous.ids.map(id => byId.get(id))
    if (snapshot.some(row => !row)) return await this.loadList(ctx, 'pending', '', '原列表已改变，已重新读取。')
    const valid = Number.isSafeInteger(pos) && pos >= 0 && pos < snapshot.length
    const selected = snapshot[valid ? pos : previous.position || 0]
    const notice = valid ? '' : '此序号超出当前列表。'
    this._view = previous.view === 'matches' ? 'pending' : previous.view || 'pending'
    this._day = previous.day || ''
    this.present(ctx, snapshot, previous.view || 'pending', notice, selected.id)
    say(notice || '第' + (pos + 1) + '条，' + clock(selected.sendAt) + '，' + selected.content + '，' + statusText(selected))
  },
  present(ctx, items, view, notice = '', focusId) {
    this._rows = items
    this._rowAccount = ctx.accountId
    this._rowSession = ctx.session
    this._position = Math.max(0, items.findIndex(row => row.id === focusId))
    this._group = view
    this._notice = notice
    // Remember the exact numbered rows spoken to this account. Never resolve an ordinal against a reordered list.
    remember(ctx.session, { ids: items.map(r => r.id), candidates: view === 'matches', view, day: this._day, position: this._position })
    this.showRow()
  },
  showRow() {
    const row = this._rows[this._position]
    const group = this._group
    const section = names[group]
    if (!row) {
      const title = group === 'pending' ? '当前没有待提醒事项' : '没有符合条件的提醒'
      this.card('list', title, this._notice || '', '', '', selectHint, section)
      this.menu([['home','返回首页'], ['new','新建提醒']])
      return
    }
    const counter = (this._position + 1) + ' / ' + this._rows.length
    this.card('list', row.content, clock(row.sendAt) + ' · ' + statusText(row),
      group === 'matches' ? '选择这条' : '查看详情', '',
      '前后滑动翻条 · 单击' + (group === 'matches' ? '选择' : '看详情') + ' · 双击返回', section, counter)
    this.setData({ notice: this._notice })
  },
  async cancelIntent(action, query, ctx, selected) {
    const snapshot = recent(ctx.session)
    const rows = await listReminders({ accountId: ctx.accountId, invoke: ctx.invoke })
    if (!ctx.current()) return
    if (selected && (selected.accountId !== ctx.accountId ||
        (action === 'confirmCancel' && selected.id !== snapshot.cancelId))) {
      this.present(ctx, viewReminders(rows, 'pending'), 'pending', '列表已改变，请重新选择提醒。')
      say('列表已改变，请重新选择提醒。')
      return
    }
    if (action === 'resumeSelection') {
      const byId = new Map(rows.map(row => [row.id, row]))
      const candidates = (snapshot.ids || []).map(id => byId.get(id)).filter(row => row?.canCancel)
      return this.present(ctx, candidates, 'matches', '请重新查看序号，再选择要取消的提醒。')
    }
    if (action === 'confirmCancel' || action === 'resumeCancel') {
      const row = rows.find(r => r.id === snapshot.cancelId)
      if (!row?.canCancel) {
        const notice = row ? '这条提醒当前为' + statusText(row) + '。' : '没有待确认的取消操作。'
        say(notice)
        return this.present(ctx, viewReminders(rows, 'pending'), 'pending', notice)
      }
      if (action === 'resumeCancel') return this.askCancel(ctx, row)
      try { await cancelReminder({ accountId: ctx.accountId, reminder: row, invoke: ctx.invoke }) }
      catch (error) {
        if (!ctx.current()) return
        if (error?.message !== 'cannot_cancel' && error?.message !== 'reminder_not_found') throw error
        remember(ctx.session, {})
        say('提醒状态已改变，请查看最新记录。')
        return await this.refreshAfterChange(ctx, 'history', '提醒状态已改变', row.content)
      }
      if (!ctx.current()) return
      remember(ctx.session, {})
      say('已取消，' + row.content + '。')
      return await this.refreshAfterChange(ctx, 'pending', '已取消 · ' + row.content, row.content)
    }
    let matches
    if (query.index != null) {
      const index = Number(query.index)
      const id = selected?.id || (Number.isSafeInteger(index) && index > 0 && snapshot.ids?.[index - 1])
      const row = id && rows.find(r => r.id === id)
      if (!row) {
        this.present(ctx, viewReminders(rows, 'pending'), 'pending', '请重新选择要取消的提醒。')
        say('这个序号已失效，请从最新的列表中重新选择。')
        return
      }
      const day = localDay(query.date)
      matches = findReminders(viewReminders([row], 'all', { day }), {
        content: typeof query.content === 'string' ? query.content.trim() : '', sendAt: absoluteTime(query),
      })
    } else {
      matches = findReminders(viewReminders(rows, 'pending', { day: localDay(query.date) }), {
        content: typeof query.content === 'string' ? query.content.trim() : '', sendAt: absoluteTime(query),
      }).filter(r => r.canCancel)
    }
    if (matches.length !== 1 || !matches[0].canCancel) {
      if (matches.length > 1) {
        this.present(ctx, matches, 'matches', '说「第一条」或滑动后单击。')
        say('找到' + matches.length + '条，请选择。' + matches.slice(0,2).map((r,i) => '第' + (i+1) + '条，' + clock(r.sendAt) + '，' + r.content).join('。'))
      } else {
        const notice = '没有匹配的可取消提醒。'
        this.present(ctx, viewReminders(rows, 'pending'), 'pending', notice)
        say(notice)
      }
      return
    }
    this.askCancel(ctx, matches[0])
  },
  askCancel(ctx, row) {
    this._shownCancel = { id: row.id, accountId: ctx.accountId }
    remember(ctx.session, { cancelId: row.id })
    this.card('confirm', row.content, clock(row.sendAt), '确认取消', '保留提醒', selectHint, '取消这条提醒？')
    this.menu([['secondary','保留提醒'], ['primary','确认取消']])
    say('确认取消' + clock(row.sendAt) + '的' + row.content + '吗？')
  },
  primary() {
    if (this._running) return
    if (this._stage === 'legacy') return this.run({ action: 'all' })
    if (this._stage === 'rejected') return this.run({ action: 'upcoming' })
    if (this._stage === 'confirm') return this.run({ action: 'confirmCancel' }, this._shownCancel)
    if (this._stage === 'retry') return this.run({ action: 'retry' })
    if (this._stage === 'debug') return this.run({ action: 'profile' })
    if (this._stage === 'error') return this.run(this._lastAction, this._lastSelection)
    if (this._stage === 'draft') return this.listen()
    if (this._stage === 'list') {
      if (this._group !== 'matches') return this.showDetail()
      return this.selectCancellation()
    }
    return this.run({ action: this._view === 'pending' ? 'upcoming' : this._view, date: this._day })
  },
  secondary() {
    if (this._stage === 'legacy') return this.run({ action: 'abandonRetry' })
    if (this._stage === 'confirm') return this.run({ action: 'dismiss' })
    return this.run({ action: this.data.otherText === '提醒记录' ? 'history' : 'upcoming' })
  },
  selectCancellation() {
    const row = this._rows[this._position]
    if (row?.canCancel) {
      return this.run({action: 'cancel', index: this._position + 1}, {id: row.id, accountId: this._rowAccount})
    }
  },
  releaseHomeRead() {
    // Navigation can proceed while a read-only home refresh is waiting for the network.
    if (this._running && this._stage === 'home') {
      this._epoch++
      this._running = false
      this.setData({busy: false})
    }
  },
  choose(index) {
    if (!this._active || this.data.voiceState) return
    const key = this._options?.[index]?.[0]
    if (key === undefined) return
    this.releaseHomeRead()
    if (this._running) return
    switch (key) {
      case 'new': return this.showNew()
      case 'timer': return this.showDurations()
      case 'speak': return this.listen()
      case 'repeat':
        this._repeat = this._rows[this._position]
        return this.showDurations()
      case 'timing': return this.showDurations(durations.indexOf(this._minutes))
      case 'submit': {
        const source = this._repeat
        const minutes = this._minutes
        return this.run({action: 'create', content: source?.content || minutes + '分钟计时结束',
          sendAt: new Date(Date.now() + minutes * 60000).toISOString()},
          {id: source?.id, accountId: source ? this._rowAccount : this._account})
      }
      case 'cancel': return this.selectCancellation()
      case 'list': return this.showRow()
      case 'primary': return this.primary()
      case 'secondary': return this.secondary()
      default: return typeof key === 'number' ? this.reviewTimer(key) : this.run({action: key})
    }
  },
  tapOption(event) {
    const offset = Number(event.currentTarget?.dataset?.offset ?? event.target?.dataset?.offset)
    if (Number.isInteger(offset)) return this.choose(this._focus + offset)
  },
  back() {
    if (this.data.voiceState) { this.stopVoice(); return true }
    if (this._stage === 'home' || this._stage === 'setup' || (this._stage === 'error' && this._isHome) || !this._active) return false
    if (this._running) {
      if (['create', 'retry', 'confirmCancel'].includes(this._lastAction?.action)) {
        this.setData({hint: '正在提交，请稍候。'})
        return true
      }
      this._epoch++
      this._running = false
      this.run({action: 'home'})
      return true
    }
    switch (this._stage) {
      case 'review': this.showDurations(durations.indexOf(this._minutes)); break
      case 'duration': this._repeat ? this.showDetail() : this.showNew(); break
      case 'detail': this.showRow(); break
      case 'confirm': this.run({ action: 'dismiss' }); break
      default: this.run({ action: 'home' })
    }
    return true
  },
  move(step) {
    if (this._running || this._stage !== 'list' || !this._rows.length) return
    this._position = (this._position + step + this._rows.length) % this._rows.length
    const prior = recent(this._rowSession)
    if (prior.ids?.[this._position] === this._rows[this._position].id) remember(this._rowSession, { ...prior, position: this._position })
    this.showRow()
  },
  stopVoice() {
    if (this._stopMic) this._stopMic()
    this._stopMic = null
    if (this._model) {
      try { this._model.destroy() } catch {}
      this._model = null
    }
    this._voiceTurn = (this._voiceTurn || 0) + 1
    this.setData({ voiceState: '' })
  },
  listen() {
    if (this._running || !this._active || !this.data.voiceEnabled || this.data.voiceState) return
    this.stopVoice()
    const turn = this._voiceTurn
    const current = () => this._active && this._voiceTurn === turn
    const fail = message => {
      if (!current()) return
      this.stopVoice()
      this.setData({ hint: message })
      say(message)
    }
    this.setData({ voiceState: '请说…' })
    try {
      this._stopMic = recognizeSpeech(async text => {
        this._stopMic = null
        this.setData({ voiceState: '识别中…' })
        try {
          const screen = this._stage === 'list' ? this._group : this._stage
          const command = await parseSpeech(text, screen, { current, onSession: session => {
            if (current()) this._model = session
          } })
          if (!current() || !command) return
          this.stopVoice()
          await this.run(command)
        } catch (error) {
          const message = error?.message || ''
          fail(/[\u3400-\u9fff]/.test(message) ? message : '语音理解失败，请再说一次。')
        }
      }, fail)
    } catch (error) { fail(error.message) }
  },
  onVoiceWakeup() { this.listen() },
  onKeyUp(event) {
    if (!this._active) return
    if (this.data.booting) {
      if (event.code === 'Enter') { event.preventDefault(); this.endBoot() }
      else if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.code)) event.preventDefault()
      return
    }
    if (event.code === 'Backspace') {
      if (this.back()) event.preventDefault()
      return
    }
    const step = ['ArrowDown','ArrowRight'].includes(event.code) ? 1 : ['ArrowUp','ArrowLeft'].includes(event.code) ? -1 : 0
    if (event.code !== 'Enter' && !step) return
    event.preventDefault()
    if (this.data.voiceState || (this._running && this._stage !== 'home')) return
    if (this._options?.length) {
      if (!step) return this.choose(this._focus)
      this._focus = (this._focus + step + this._options.length) % this._options.length
      return this.drawMenu()
    }
    if (this._stage === 'list' && step) return this.move(step)
    if (!step && this.data.primaryText) return this.primary()
  },
}
</script>

<page>
  <view class="stage">
   <view class="{{booting ? 'boot' : 'hidden'}}" bindtap="endBoot">
    <view class="boot-panel">
      <view class="signal"><view class="{{signal === 0 ? 'ray bright' : 'ray'}}"></view><view class="{{signal === 1 ? 'ray mid bright' : 'ray mid'}}"></view><view class="{{signal === 2 ? 'ray short bright' : 'ray short'}}"></view></view>
      <view class="boot-copy"><text class="boot-name">信风提醒</text><text class="boot-status">{{bootMessage}}</text></view>
    </view>
    <text class="boot-skip">单击镜腿进入菜单</text>
    <text class="signature">胜擎未来科技有限公司</text>
   </view>
   <view class="{{booting ? 'hidden' : 'screen'}}">
    <view class="head"><text class="brand">{{section === '信风提醒' ? section : '信风提醒 · ' + section}}</text><text class="{{voiceEnabled ? 'voice' : 'hidden'}}" bindtap="listen">{{voiceState || '说话'}}</text><text class="count">{{busy ? '读取中…' : (counter || menuCounter)}}</text></view>
    <view class="card"><text class="subject">{{title}}</text><text class="detail">{{detail}}</text></view>
    <text class="{{notice ? 'notice' : 'hidden'}}">{{notice}}</text>
    <view class="controls">
      <text class="{{previousChoice ? 'option' : 'hidden'}}" data-offset="-1" bindtap="tapOption">{{previousChoice}}</text>
      <text class="{{focusLabel ? 'option selected' : 'hidden'}}" data-offset="0" bindtap="tapOption">› {{focusLabel}}</text>
      <text class="{{nextChoice ? 'option' : 'hidden'}}" data-offset="1" bindtap="tapOption">{{nextChoice}}</text>
      <text class="{{!focusLabel && primaryText ? 'primary' : 'hidden'}}" bindtap="primary">{{primaryText}}</text>
    </view>
    <text class="hint">{{hint}}</text>
   </view>
  </view>
</page>

<style>
page { width:100%; height:100%; background-color:#000; color:#99ffac; }
.stage,.boot { position:relative; width:100%; height:100%; }
.boot { display:flex; flex-direction:column; justify-content:center; align-items:center; }
.boot-panel { display:flex; flex-direction:row; align-items:center; }
.signal { width:60px; margin-right:17px; display:flex; flex-direction:column; align-items:flex-end; }
.ray { width:56px; height:4px; margin:4px 0; border-radius:2px; background-color:#346a43; }
.mid { width:40px; }
.short { width:24px; }
.bright { background-color:#99ffac; }
.boot-copy { display:flex; flex-direction:column; }
.boot-name { font-size:28px; font-weight:bold; }
.boot-status,.boot-skip,.signature { font-size:14px; color:#82c78c; }
.boot-status { margin-top:6px; }
.boot-skip { margin-top:18px; }
.signature { position:absolute; bottom:14px; width:100%; text-align:center; font-size:12px; }
.screen { width:100%; height:100%; box-sizing:border-box; padding:18px 24px; display:flex; flex-direction:column; justify-content:center; }
.head,.controls { display:flex; flex-direction:row; align-items:center; }
.head { justify-content:space-between; padding-bottom:8px; border-bottom:1px solid #396741; }
.voice { font-size:14px; margin:0 10px 0 auto; }
.brand { font-size:18px; font-weight:700; }
.count,.detail,.hint { color:#82c78c; }
.count { font-size:14px; }
.card { margin:12px 0; display:flex; flex-direction:column; }
.subject { font-size:27px; font-weight:700; line-height:32px; max-height:96px; overflow:hidden; }
.detail { font-size:16px; margin-top:6px; }
.primary,.option { font-size:15px; padding:3px 8px; margin-right:8px; }
.hidden { display:none; }
.selected { font-weight:700; border:1px solid #99ffac; border-radius:6px; }
.primary { border:1px solid #99ffac; border-radius:6px; }
.hint { font-size:13px; margin-top:4px; }
.notice { font-size:13px; line-height:16px; max-height:16px; overflow:hidden; }
@media (max-height:200px) {
  .boot-name { font-size:22px; }
  .boot-skip { margin-top:5px; }
  .signature { bottom:3px; }
  .screen { padding:3px 14px; }
  .head { padding-bottom:2px; }
  .brand { font-size:15px; }
  .card { margin:4px 0; }
  .subject { font-size:20px; line-height:22px; max-height:44px; }
  .detail { font-size:14px; margin-top:1px; }
  .controls { min-height:22px; }
  .primary,.option { font-size:13px; padding:1px 5px; }
  .hint { font-size:12px; }
}
</style>
