<script def>
{
  "navigationBarTitleText": "信风提醒",
  "target": "_blank"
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

const names = { pending: '待提醒', history: '提醒记录', overdue: '已到点', all: '全部提醒', matches: '选择提醒' }
const homeViews = ['pending', 'history', 'overdue', 'all']
const mainMenu = homeViews.map(view => [view, names[view]])
const hostActions = {
  open: 'home', launch: 'home', resume: 'home', '打开': 'home', '进入': 'home', '启动': 'home', '首页': 'home',
  '创建提醒': 'create', '新建提醒': 'create',
  '待提醒': 'upcoming', '查看待提醒': 'upcoming', '查看列表': 'upcoming',
  '全部提醒': 'all', '提醒记录': 'history', '已到点': 'overdue', '过期提醒': 'overdue',
  '取消提醒': 'cancel', '确认取消': 'confirmCancel', '重试原预约': 'retry',
}
const openName = /^(?:(?:请|帮我)?(?:打开|进入|启动|回到|返回))?信[风封]提醒(?:的?(?:首页|主页|应用))?$/
function isOpenRequest(value) {
  return typeof value === 'string' && openName.test(value.replace(/[，。！!？?\s]/g, ''))
}
function launchCommand(query) {
  const input = {}
  for (const key of ['action','content','delaySeconds','sendAt','date','index']) {
    if (query?.[key] != null && query[key] !== '') input[key] = query[key]
  }
  if (isOpenRequest(input.action)) return { action: 'home' }
  if (Object.prototype.hasOwnProperty.call(hostActions, input.action)) input.action = hostActions[input.action]
  if (!input.action || input.action === 'create') {
    if (!input.sendAt && input.delaySeconds == null && (!String(input.content || '').trim() || isOpenRequest(input.content))) {
      return { action: 'home' }
    }
  }
  return input
}
const selectHint = '滑动选择 · 单击确认'
const clickGuardMs = 650
const errors = {
  open_service_timeout: '连接 Rokid 账号服务超时，请重试。',
  account_profile_timeout: '读取 Rokid 账号超时，请重试。',
  workflow_mismatch: '工作流回包不完整，请检查对应分支。',
  workflow_timeout: '暂未收到工作流回复，请重试。',
  workflow_auth_required: '灵珠账号授权未通过，请检查 Rokid 账号的登录和授权状态。',
  workflow_account_info_disabled: '请开发者在 AIUI Studio「权限依赖」中勾选「Rokid 账号信息」并保存。',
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
// Show the newest words as ASR revises its full snapshot. Parsing uses the complete transcript.
function transcriptCaption(text) {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  return chars.length > 20 ? '…' + chars.slice(-20).join('') : chars.join('')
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
  data: {
    opening: true, choosing: false, section: '待提醒', title: '正在读取提醒…', detail: '', counter: '', hint: '胜擎未来科技有限公司',
    primaryText: '', otherText: '', focusLabel: '', notice: '', busy: false, voiceState: '', voiceTranscript: '', voiceCaption: '', voicePulse: 0,
  },
  onLoad(query = {}) {
    this._closing = false
    this._unloaded = false
    this._closeTimer = null
    this._active = false
    this._opening = true
    this._sessionAccount = null
    this._conversation = null
    this._command = launchCommand(query)
    this._epoch = 0
    const configured = !debugProfile && Boolean(workflowAgentId) && workflowReady
    this.setData({ voiceEnabled: configured })
    this._homeIndex = 0
    this._view = 'pending'
    this._day = ''
  },
  onShow() {
    if (this._unloaded || this._active) return
    this._closing = false
    this._active = true
    this._clickGuardUntil = Date.now() + clickGuardMs
    if (!this._command) this._homeIndex = 0
    const query = this._command || { action: 'home' }
    this._command = null
    this.run(query, null, query.action !== 'home')
  },
  onHide() { this.suspend() },
  onUnload() {
    this._unloaded = true
    this.suspend()
  },
  suspend() {
    if (this._closeTimer != null) {
      clearTimeout(this._closeTimer)
      this._closeTimer = null
    }
    if (!this._active) return
    this._allRows = null
    this._rowSession = null
    this._active = false
    this._epoch++
    this._running = false
    this.stopVoice()
    this._rows = []
    this._options = []
    this._lastClick = null
    this._shownCancel = null
    this._opening = false
  },
  card(stage, title, detail = '', primaryText = '', otherText = '', hint = '', section = '信风提醒', counter = '', options = [], focus = 0) {
    this._stage = stage
    if (!options.length && stage !== 'list' && primaryText) {
      options = [['primary', primaryText]]
      if (otherText) options.push(['secondary', otherText])
    }
    this._options = options
    this._focus = focus
    this.setData({
      opening: Boolean(this._opening && stage === 'home' && !this._allRows && !this._homeError),
      choosing: stage !== 'home' && options.length > 0, focusLabel: options[focus]?.[1] || '',
      section: section === '信风提醒' ? '待提醒' : section, counter, title, detail, primaryText, otherText,
      hint: hint || (primaryText ? selectHint : ''), notice: stage === 'list' ? this._notice : '',
    })
  },
  drawMenu() {
    this.setData({ focusLabel: this._options[this._focus][1], choosing: this._stage !== 'home' })
  },
  showHome(index = this._homeIndex) {
    const options = this._homeError ? [...mainMenu, ['home', '重新读取']] : mainMenu
    const pos = Math.max(0, Math.min(index, options.length - 1))
    this._homeIndex = pos
    const view = homeViews[pos] || 'pending'
    const rows = this._allRows && viewReminders(this._allRows, view)
    const first = rows?.[0]
    const empty = view === 'pending' ? '当前没有待提醒事项' : '没有符合条件的提醒'
    const title = this._homeError ? '暂时读不到提醒' : first?.content || (rows ? empty : '正在读取提醒…')
    const detail = this._homeError || (first ? clock(first.sendAt) + ' · ' + statusText(first) : '')
    let hint = rows || this._homeError ? '滑动分类 · 单击浏览 · 长按说话 · 双击退出' : (this._opening ? '胜擎未来科技有限公司' : '')
    if (pos === mainMenu.length) hint = '单击重新读取'
    this.card('home', title, detail, '', '', hint,
      names[view], rows?.length ? rows.length + ' 条' : '', options, pos)
    if (rows && this._rowSession) remember(this._rowSession, { ids: rows.map(row => row.id), view, position: 0 })
  },
  returnToCategories() {
    this._isHome = true
    if (!this._allRows) return this.navigate({ action: 'home' })
    this.showHome()
  },
  navigate(query, selected = null) {
    return this.run(query, selected, false)
  },
  async run(query = {}, selected = null, spoken = true) {
    if (this._running || !this._active) return
    if (this.data.voiceState) this.stopVoice()
    const epoch = this._epoch = (this._epoch || 0) + 1
    const current = () => this._active && this._epoch === epoch
    const requested = query.action || (query.content || query.sendAt || query.delaySeconds != null ? 'create' : 'upcoming')
    const action = !spoken && (requested === 'create' || requested === 'retry') ? 'home' : requested
    this._running = true
    this._isHome = action === 'home'
    if (action === 'home') {
      this._allRows = null
      if (this._homeIndex >= homeViews.length) this._homeIndex = 0
      this._homeError = ''
      this.showHome()
    }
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
      const api = await accountStep(createOpenAPI(), 'open_service_timeout')
      if (!current()) return
      stage = 'profile'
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
      if (this._account !== accountId) {
        this._allRows = null
        this._rows = []
        if (this._account && action !== 'home') this.card('loading', '正在读取提醒…')
      }
      const session = reminderSession(workflowAgentId, accountId)
      this._rowSession = session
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
      const ctx = { session, accountId, invoke, current, say: text => { if (spoken) say(text) } }
      this._account = accountId
      if (action === 'home') {
        const rows = await listReminders({accountId, invoke})
        if (!current()) return
        this._allRows = rows
        this._day = ''
        this.showHome()
        console.info('[信风提醒] home list ready')
        return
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
        this._homeError = hint
        this.showHome()
        return
      }
      const retryCreate = this._stage === 'submitting'
      if (retryCreate) this.card('retry', hint, '', '查看提醒', '', '说「重试原预约」可继续。')
      else if (action === 'create' || action === 'retry') this.card('rejected', hint, '', '查看提醒')
      else this.card('error', hint, '', '重试', '查看提醒')
      if (spoken) say(hint)
    } finally {
      if (current()) {
        this._opening = false
        this._running = false
        this.setData({ busy: false })
        if (spoken && this._stage === 'draft') this.listen()
      }
    }
  },
  async createReminder(action, query, ctx) {
    let task = ctx.session.task
    if (task?.reminderId) task = null
    if (hasPendingTicket(task)) {
      this.card('legacy', '旧版预约待核对', task.content, '查看记录', '放弃原重试', '核对后可说「放弃上次重试」。')
      ctx.say('旧版预约可能已经发出。请先查看提醒记录，核对后可说放弃上次重试。')
      return
    }
    if (action === 'create' && task) {
      this.card('retry', '上次预约待确认', task.content, '查看提醒', '', '说「重试原预约」可继续。')
      ctx.say('上次预约结果待确认，请说重试，或查看提醒后说放弃上次重试。')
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
        this.card('draft', question, content || (sendAt ? clock(sendAt) : ''), '', '', '', '创建提醒')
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
        ctx.say(message)
        return
      }
      throw error
    }
    if (!ctx.current()) return
    const message = '已设好，' + clock(confirmed.sendAt) + '提醒你' + confirmed.content + '。'
    ctx.say(message)
    await this.refreshAfterChange(ctx, 'pending', '已预约', confirmed.content, confirmed.reminderId)
  },
  async refreshAfterChange(ctx, view, title, content, focusId) {
    this._allRows = null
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
    this._allRows = rows
    this._homeError = ''
    const items = viewReminders(rows, view, { day })
    this.present(ctx, items, view, notice || (day && day + ' 的提醒'), focusId)
    if (quiet) return
    const lead = notice || (day ? day + '的' : '') + names[view]
    const first = items[0]
    ctx.say(first ? lead + '，共' + items.length + '条。' + clock(first.sendAt) + '，' + first.content +
      (view === 'pending' ? '' : '，' + statusText(first)) : lead + '，没有记录。')
  },
  async readRow(ctx, action, index) {
    const previous = recent(ctx.session)
    if (!previous.ids?.length) return await this.loadList(ctx, 'pending')
    const offset = action === 'next' ? 1 : -1
    const pos = action === 'read' ? Number(index) - 1 : (previous.position || 0) + offset
    const rows = await listReminders({ accountId: ctx.accountId, invoke: ctx.invoke })
    if (!ctx.current()) return
    this._allRows = rows
    const byId = new Map(rows.map(row => [row.id, row]))
    const snapshot = previous.ids.map(id => byId.get(id))
    if (snapshot.some(row => !row)) return await this.loadList(ctx, 'pending', '', '原列表已改变，已重新读取。')
    const valid = Number.isSafeInteger(pos) && pos >= 0 && pos < snapshot.length
    const selected = snapshot[valid ? pos : previous.position || 0]
    const notice = valid ? '' : '此序号超出当前列表。'
    this._view = previous.view === 'matches' ? 'pending' : previous.view || 'pending'
    this._day = previous.day || ''
    this.present(ctx, snapshot, previous.view || 'pending', notice, selected.id)
    ctx.say(notice || '第' + (pos + 1) + '条，' + clock(selected.sendAt) + '，' + selected.content + '，' + statusText(selected))
  },
  present(ctx, items, view, notice = '', focusId) {
    this._rows = items
    this._rowAccount = ctx.accountId
    this._rowSession = ctx.session
    this._position = Math.max(0, items.findIndex(row => row.id === focusId))
    this._group = view
    const index = homeViews.indexOf(view)
    if (index >= 0) this._homeIndex = index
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
      this.card('list', title, this._notice || '', '返回分类', '', '双击返回分类', section)
      return
    }
    const counter = (this._position + 1) + ' / ' + this._rows.length
    let actionLabel = '返回分类'
    if (group === 'matches') actionLabel = '选择这条'
    else if (group === 'pending' && row.canCancel) actionLabel = '取消这条'
    this.card('list', row.content, clock(row.sendAt) + ' · ' + statusText(row),
      actionLabel, '', '滑动翻条 · 单击' + actionLabel + ' · 双击返回', section, counter)
  },
  async cancelIntent(action, query, ctx, selected) {
    const snapshot = recent(ctx.session)
    const rows = await listReminders({ accountId: ctx.accountId, invoke: ctx.invoke })
    if (!ctx.current()) return
    this._allRows = rows
    if (selected && (selected.accountId !== ctx.accountId ||
        (action === 'confirmCancel' && selected.id !== snapshot.cancelId))) {
      this.present(ctx, viewReminders(rows, 'pending'), 'pending', '列表已改变，请重新选择提醒。')
      ctx.say('列表已改变，请重新选择提醒。')
      return
    }
    if (action === 'confirmCancel') {
      const row = rows.find(r => r.id === snapshot.cancelId)
      if (!row?.canCancel) {
        const notice = row ? '这条提醒当前为' + statusText(row) + '。' : '没有待确认的取消操作。'
        ctx.say(notice)
        return this.present(ctx, viewReminders(rows, 'pending'), 'pending', notice)
      }
      try { await cancelReminder({ accountId: ctx.accountId, reminder: row, invoke: ctx.invoke }) }
      catch (error) {
        if (!ctx.current()) return
        if (error?.message !== 'cannot_cancel' && error?.message !== 'reminder_not_found') throw error
        remember(ctx.session, {})
        ctx.say('提醒状态已改变，请查看最新记录。')
        return await this.refreshAfterChange(ctx, 'history', '提醒状态已改变', row.content)
      }
      if (!ctx.current()) return
      remember(ctx.session, {})
      ctx.say('已取消，' + row.content + '。')
      return await this.refreshAfterChange(ctx, 'pending', '已取消 · ' + row.content, row.content)
    }
    let matches
    if (query.index != null) {
      const index = Number(query.index)
      const id = selected?.id || (Number.isSafeInteger(index) && index > 0 && snapshot.ids?.[index - 1])
      const row = id && rows.find(r => r.id === id)
      if (!row) {
        this.present(ctx, viewReminders(rows, 'pending'), 'pending', '请重新选择要取消的提醒。')
        ctx.say('这个序号已失效，请从最新的列表中重新选择。')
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
        ctx.say('找到' + matches.length + '条，请选择。' + matches.slice(0,2).map((r,i) => '第' + (i+1) + '条，' + clock(r.sendAt) + '，' + r.content).join('。'))
      } else {
        const notice = '没有匹配的可取消提醒。'
        this.present(ctx, viewReminders(rows, 'pending'), 'pending', notice)
        ctx.say(notice)
      }
      return
    }
    this.askCancel(ctx, matches[0])
  },
  askCancel(ctx, row) {
    this._shownCancel = { id: row.id, accountId: ctx.accountId, from: this._stage }
    remember(ctx.session, { cancelId: row.id })
    this.card('confirm', row.content, clock(row.sendAt), '确认取消', '保留提醒', selectHint, '取消这条提醒？', '',
      [['secondary','保留提醒'], ['primary','确认取消']])
    ctx.say?.('确认取消' + clock(row.sendAt) + '的' + row.content + '吗？')
  },
  keepReminder() {
    const { id, from } = this._shownCancel
    this._shownCancel = null
    const ctx = { accountId: this._account, session: this._rowSession }
    remember(ctx.session, {})
    if (from === 'home') return this.returnToCategories()
    if (from === 'list' && this._rowAccount === ctx.accountId && this._rows.length) {
      return this.present(ctx, this._rows, this._group, this._notice, this._rows[this._position].id)
    }
    this._view = 'pending'
    this._day = ''
    this.present(ctx, viewReminders(this._allRows, 'pending'), 'pending', '', id)
  },
  primary() {
    if (this._running) return
    if (this._stage === 'legacy') return this.navigate({ action: 'all' })
    if (this._stage === 'rejected') return this.navigate({ action: 'upcoming' })
    if (this._stage === 'confirm') return this.navigate({ action: 'confirmCancel' }, this._shownCancel)
    if (this._stage === 'retry') return this.navigate({ action: 'all' })
    if (this._stage === 'debug') return this.navigate({ action: 'profile' })
    if (this._stage === 'error') return this.navigate(this._lastAction, this._lastSelection)
    if (this._stage === 'list') {
      if ((this._group === 'pending' || this._group === 'matches') && this._rows[this._position]?.canCancel) return this.selectCancellation()
      return this.returnToCategories()
    }
    return this.navigate({ action: this._view === 'pending' ? 'upcoming' : this._view, date: this._day })
  },
  secondary() {
    if (this._stage === 'legacy') return this.navigate({ action: 'abandonRetry' })
    if (this._stage === 'confirm') return this.keepReminder()
    return this.navigate({ action: this.data.otherText === '提醒记录' ? 'history' : 'upcoming' })
  },
  selectCancellation() {
    const row = this._rows[this._position]
    if (row?.canCancel) this.askCancel({ accountId: this._rowAccount, session: this._rowSession }, row)
  },
  releaseHomeRead() {
    // Navigation can proceed while a read-only home refresh is waiting for the network.
    if (this._running && this._isHome && this._stage === 'home') {
      this._epoch++
      this._running = false
      this.setData({busy: false})
    }
  },
  choose(index) {
    if (!this._active || this._running || this.data.voiceState) return
    const key = this._options?.[index]?.[0]
    if (key === undefined) return
    switch (key) {
      case 'primary': return this.primary()
      case 'secondary': return this.secondary()
      default:
        if (homeViews.includes(key) && this._allRows) {
          this._isHome = false
          this._view = key
          this._day = ''
          return this.present({ accountId: this._account, session: this._rowSession }, viewReminders(this._allRows, key), key)
        }
        return this.navigate({ action: key === 'pending' ? 'upcoming' : key })
    }
  },
  activate() {
    return this.clickSelection('tap')
  },
  clickSelection(source) {
    if (!this._active || this._closing) return
    const now = Date.now()
    if (now < this._clickGuardUntil) return
    // Some hosts deliver one temple click as both Enter and a focused element tap.
    if (this._lastClick && this._lastClick.source !== source && now - this._lastClick.time < 250) {
      this._lastClick = null
      return
    }
    this._lastClick = { source, time: now }
    if (this.data.voiceState) return this._stopMic?.finish?.()
    if (this._running) return
    if (this._options?.length) return this.choose(this._focus)
    if (this.data.primaryText) return this.primary()
  },
  back() {
    if (this.data.voiceState) { this.stopVoice(); return true }
    if (this._isHome || this._stage === 'setup' || this._stage === 'debug') {
      this._closing = true
      this._epoch++
      this._running = false
      // Let the host handle the root Backspace. Some hosts only implement this default action.
      this._closeTimer = setTimeout(() => {
        this._closeTimer = null
        if (!this._active) return
        try { if (typeof window !== 'undefined') window.close?.() } catch {}
      }, 350)
      return false
    }
    if (this._running) {
      if (['create', 'retry', 'confirmCancel'].includes(this._lastAction?.action)) {
        this.setData({hint: '正在提交，请稍候。'})
        return true
      }
      this._epoch++
      this._running = false
      this.setData({ busy: false })
    }
    if (this._stage === 'confirm') this.keepReminder()
    else this.returnToCategories()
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
    if (this.data.voiceState) {
      this._clickGuardUntil = Date.now() + clickGuardMs
      this.setData({ voiceState: '', voiceTranscript: '', voiceCaption: '', voicePulse: 0 })
    }
  },
  listen() {
    if ((this._running && !this._isHome) || !this._active || !this.data.voiceEnabled || this.data.voiceState) return
    this.stopVoice()
    const turn = this._voiceTurn
    const current = () => this._active && this._voiceTurn === turn
    const fail = message => {
      if (!current()) return
      this.stopVoice()
      this.setData({ hint: message })
      say(message)
    }
    const prompt = this._stage === 'draft' ? this.data.title : '请说…'
    this.setData({ voiceState: '聆听中', voiceCaption: prompt })
    try {
      this._stopMic = recognizeSpeech(async text => {
        if (!current()) return
        this._stopMic = null
        this.setData({ voiceState: '识别中', voiceTranscript: text, voiceCaption: transcriptCaption(text) })
        try {
          const screen = this._stage === 'list' ? this._group : this._stage
          const command = await parseSpeech(text, screen, { current, onSession: session => {
            if (current()) this._model = session
          } })
          if (!current() || !command) return
          this.stopVoice()
          this.releaseHomeRead()
          await this.run(command)
        } catch (error) {
          const message = error?.message || ''
          fail(/[\u3400-\u9fff]/.test(message) ? message : '语音理解失败，请再说一次。')
        }
      }, fail, transcript => {
        if (!current() || this.data.voiceTranscript === transcript) return
        this.setData({ voiceTranscript: transcript, voiceCaption: transcriptCaption(transcript) || prompt, voicePulse: (this.data.voicePulse + 1) % 3 })
      })
    } catch (error) { fail(error.message) }
  },
  onVoiceWakeup(event) {
    if (!this._active || this._closing || !this.data.voiceEnabled) return
    if (this.data.voiceState) {
      event?.preventDefault?.()
      this._clickGuardUntil = Date.now() + clickGuardMs
      this._stopMic?.refresh?.()
      return
    }
    if (this._running && !this._isHome) return
    event?.preventDefault?.()
    this._clickGuardUntil = Date.now() + clickGuardMs
    this.listen()
  },
  onKeyUp(event) {
    if (!event) return
    const code = event.code ?? ''
    if (this._closing) {
      // If neither route closed the agent, another intentional Back can retry the host default.
      if (code !== 'Backspace' || event.repeat || !this._active || this._closeTimer != null) event.preventDefault?.()
      return
    }
    if (!this._active) return
    if (code === 'Backspace') {
      if (event.repeat || this.back()) event.preventDefault?.()
      return
    }
    const click = code === 'Enter' || code === ''
    // A temple swipe can report horizontal keys before its final Up or Down.
    if (!click && code !== 'ArrowUp' && code !== 'ArrowDown') return
    event.preventDefault?.()
    if (event.repeat) return
    if (click) return this.clickSelection('key')
    if (this.data.voiceState || (this._running && !(this._isHome && this._stage === 'home'))) return
    const step = code === 'ArrowDown' ? 1 : -1
    if (this._options?.length) {
      const index = (this._focus + step + this._options.length) % this._options.length
      if (this._stage === 'home') return this.showHome(index)
      this._focus = index
      return this.drawMenu()
    }
    if (this._stage === 'list') return this.move(step)
  },
}
</script>

<page>
  <view class="home">
    <view class="{{voiceState ? 'surface behind' : 'surface'}}">
      <view class="head">
        <text class="brand">信风提醒</text>
        <view ink:if="{{opening}}" class="opening-line"></view>
      </view>
      <view class="section-line"><text class="label">{{counter ? section + '  ·  ' + counter : section}}</text></view>
      <view class="subject-line"><text class="subject">{{title}}</text></view>
      <view class="meta-line"><text class="meta">{{detail}}</text></view>
      <view class="action-line" bindtap="activate">
        <text class="action">{{choosing ? '› ' + focusLabel + '　' + hint : notice || hint}}</text>
      </view>
    </view>
    <view ink:if="{{voiceState}}" class="voice-panel">
      <view class="voice-head">
        <view class="{{voiceState === '识别中' ? 'voice-mark steady' : 'voice-mark pulse-' + voicePulse}}"></view>
        <text class="voice-label">{{voiceState === '识别中' ? '正在理解' : '正在听'}}</text>
      </view>
      <view class="caption-line"><text class="caption">{{voiceCaption}}</text></view>
      <text class="voice-controls">{{voiceState === '识别中' ? '双击取消' : '单击说完 · 双击取消'}}</text>
    </view>
  </view>
</page>

<style>
page { width:100%; height:100%; background-color:#000; color:#a8ffb7; }
.home { position:relative; width:480px; height:352px; min-width:100%; max-width:100%; min-height:100%; max-height:100%; overflow:hidden; }
.surface { width:100%; height:100%; box-sizing:border-box; padding:12px 24px; display:flex; flex-direction:column; justify-content:center; overflow:hidden; }
.head,.section-line,.subject-line,.meta-line,.action-line { width:100%; box-sizing:border-box; flex-shrink:0; overflow:hidden; }
.head { position:relative; height:34px; margin-bottom:14px; border-bottom:1px solid #376a40; }
.opening-line { position:absolute; bottom:0; width:25%; height:2px; background-color:#a8ffb7; animation:opening-scan 1.2s ease-in-out infinite alternate; }
@keyframes opening-scan { from { transform:translateX(0); } to { transform:translateX(300%); } }
.section-line { height:26px; }
.subject-line { height:62px; margin-top:6px; }
.meta-line { height:24px; margin-top:4px; }
.action-line { height:24px; margin-top:14px; }
.brand,.label,.subject,.meta,.action { display:block; width:100%; box-sizing:border-box; }
.brand,.label,.meta,.action { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.brand { font-size:19px; line-height:26px; font-weight:bold; }
.label { font-size:16px; line-height:22px; color:#7eca8c; }
.subject { font-size:25px; line-height:31px; font-weight:bold; }
.meta { font-size:16px; line-height:22px; color:#94dfa2; }
.action { font-size:14px; line-height:20px; color:#82c78c; }
.behind { opacity:0.32; filter:blur(2px); }
.voice-panel { position:absolute; left:5%; bottom:7%; width:90%; box-sizing:border-box; padding:13px 16px; background-color:#000; border:1px solid #659e70; border-radius:8px; z-index:2; }
.voice-head { display:flex; flex-direction:row; align-items:center; height:20px; }
.voice-mark { height:3px; width:17px; margin-right:8px; background-color:#a8ffb7; }
.pulse-1 { width:23px; }
.pulse-2 { width:20px; }
.steady { background-color:#72ae7e; }
.voice-label,.voice-controls { font-size:14px; line-height:18px; color:#94dfa2; }
.caption-line { height:54px; margin:5px 0; overflow:hidden; }
.caption { font-size:21px; line-height:27px; color:#b3ffc1; font-weight:bold; }
@media (max-height:210px) {
  .voice-panel { bottom:4px; padding:4px 10px; }
  .voice-head { height:16px; }
  .caption-line { height:40px; margin:2px 0; }
  .caption { font-size:17px; line-height:20px; }
  .voice-label,.voice-controls { font-size:12px; line-height:15px; }
  .surface { padding:3px 12px; }
  .head { height:20px; margin-bottom:1px; }
  .section-line { height:17px; }
  .subject-line { height:24px; margin-top:1px; }
  .meta-line { height:17px; margin-top:1px; }
  .action-line { height:17px; margin-top:2px; }
  .brand { font-size:15px; line-height:18px; }
  .label,.meta,.action { font-size:13px; line-height:16px; }
  .subject { font-size:19px; line-height:22px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
}
</style>
