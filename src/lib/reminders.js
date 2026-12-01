// List and cancel are always restricted to the current glasses account. The plugin
// also offers an agent-wide listing, so omitting an unavailable account is unsafe.
function recipient(value) {
  let id = value
  if (typeof value === 'string' && value.startsWith('"')) {
    try { id = JSON.parse(value) } catch { throw Error('invalid_account_id') }
  }
  if (typeof id !== 'string' || !id || id !== id.trim() || id.length > 256 || /["\u0000-\u001f\u007f]/.test(id)) {
    throw Error('invalid_account_id')
  }
  return id
}

export async function listReminders({ accountId, invoke }) {
  const account = recipient(accountId)
  const rows = new Map()
  const cursors = new Set()
  let cursor = ''
  do {
    const input = { accountId: account, limit: 50 }
    if (cursor) input.cursor = cursor
    const page = await invoke('list', input)
    if (!Array.isArray(page?.items) || typeof page.nextCursor !== 'string') throw Error('workflow_mismatch')
    for (const row of page.items) {
      if (!row || recipient(row.accountId) !== account || typeof row.id !== 'string' || !row.id ||
          typeof row.content !== 'string' || typeof row.canCancel !== 'boolean' || !Object.prototype.hasOwnProperty.call(statusNames, row.status) ||
          typeof row.sendAt !== 'string' || !Number.isFinite(Date.parse(row.sendAt))) throw Error('workflow_mismatch')
      rows.set(row.id, row)
    }
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw Error('workflow_mismatch')
    cursors.add(cursor)
  } while (cursor)
  return Array.from(rows.values())
}

const statusNames = {
  queued: '待提醒', sending: '投递中', sent: '云端已受理', opened: '已打开',
  failed: '投递失败', uncertain: '投递结果待确认', cancelled: '已取消',
}

export function statusText(row, now = Date.now()) {
  if (row.status === 'queued' && Date.parse(row.sendAt) <= now) return '到点待投递'
  return statusNames[row.status] || '状态未知'
}

function localDay(time) {
  const date = new Date(time)
  const pad = value => String(value).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

export function viewReminders(rows, view, { day = '', now = Date.now() } = {}) {
  const filtered = rows.filter(row => {
    if (day && localDay(row.sendAt) !== day) return false
    const pending = row.status === 'queued' || row.status === 'sending'
    const due = Date.parse(row.sendAt) <= now
    switch (view) {
      case 'pending': return pending
      case 'overdue': return due
      case 'history': return due || !pending
      case 'all': return true
      default: return false
    }
  })
  const order = view === 'history' || view === 'overdue' ? -1 : 1
  return filtered.sort((a, b) => order * (Date.parse(a.sendAt) - Date.parse(b.sendAt)) || a.id.localeCompare(b.id))
}

// An ordinal refers to the displayed snapshot before any eligibility filtering.
// A spoken time such as 15:00 identifies that minute, even if the clock also recorded seconds.
export function findReminders(rows, { content = '', sendAt = '', index } = {}) {
  let candidates = rows
  if (index !== undefined) {
    if (!Number.isSafeInteger(index) || index < 1 || index > rows.length) return []
    candidates = [rows[index - 1]]
  }
  const query = content.trim().toLowerCase()
  return candidates.filter(row =>
    (!query || row.content.toLowerCase().includes(query)) &&
    (!sendAt || Math.floor(Date.parse(sendAt) / 60000) === Math.floor(Date.parse(row.sendAt) / 60000)))
}

export async function cancelReminder({ accountId, reminder, invoke }) {
  const account = recipient(accountId)
  if (!reminder || recipient(reminder.accountId) !== account) throw Error('invalid_account_id')
  if (!reminder.canCancel || reminder.status !== 'queued') throw Error('cannot_cancel')
  if (typeof reminder.id !== 'string' || !reminder.id) throw Error('workflow_mismatch')
  const reply = await invoke('cancel', { accountId: account, id: reminder.id })
  if (!reply || reply.id !== reminder.id || reply.status !== 'cancelled') throw Error('workflow_mismatch')
  return reply
}
