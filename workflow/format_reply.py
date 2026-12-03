"""Lingzhu code node. Bind op to a branch constant and the remaining inputs to named outputs."""
import json
import re


STATUSES = ('queued', 'sending', 'sent', 'opened', 'failed', 'uncertain', 'cancelled')
ERRORS = {
    'invalid_input', 'invalid_request_id', 'request_id_required', 'idempotency_conflict',
    'invalid_account_id', 'invalid_send_at', 'invalid_content', 'monthly_quota_exceeded',
    'cannot_cancel', 'reminder_not_found', 'invalid_cursor', 'invalid_status',
    'invalid_limit', 'subscription_revoked',
}


def reply(body):
    return {'reply': 'TRADEWIND_RESULT\n' + json.dumps(body, ensure_ascii=False, separators=(',', ':'))}


def required(params, key):
    value = params.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError('workflow_mismatch')
    return value


def recipient(account):
    if account.startswith('"'):
        account = json.loads(account)
    if not isinstance(account, str) or not account or account != account.strip() or re.search(r'["\x00-\x1f\x7f]', account):
        raise ValueError('workflow_mismatch')
    return account


async def main(args):
    p = args.params
    try:
        if p.get('error'):
            error = p['error']
            return reply({'error': error if isinstance(error, str) and error in ERRORS else 'workflow_error'})
        op = p.get('op')
        if op == 'prepare':
            return reply({'requestId': required(p, 'requestId')})
        if op in ('list', 'listPage'):
            account = recipient(required(p, 'currentAccountId'))
            items = p.get('items')
            if isinstance(items, str):
                items = json.loads(items)
            cursor = p.get('nextCursor')
            if not isinstance(items, list) or not isinstance(cursor, str):
                raise ValueError('workflow_mismatch')
            rows = []
            for row in items:
                # Lingzhu passes some list<object> outputs to Python as a list of JSON strings.
                if isinstance(row, str):
                    row = json.loads(row)
                if not isinstance(row, dict):
                    raise ValueError('workflow_mismatch')
                if recipient(required(row, 'accountId')) != account:
                    return reply({'error': 'account_mismatch'})
                if row.get('status') not in STATUSES or type(row.get('canCancel')) is not bool:
                    raise ValueError('workflow_mismatch')
                clean = {k: required(row, k) for k in ('id', 'requestId', 'agentId', 'content', 'status', 'createdAt', 'sendAt')}
                rows.append(dict(clean, accountId=account, canCancel=row['canCancel']))
            return reply({'items': rows, 'nextCursor': cursor})
        if op == 'schedule':
            result = {k: required(p, k) for k in ('requestId', 'id', 'status', 'sendAt')}
            if result['requestId'] == required(p, 'expectedRequestId') and result['status'] in STATUSES:
                return reply(result)
        if op == 'cancel':
            result = {k: required(p, k) for k in ('id', 'status', 'sendAt')}
            if result['id'] == required(p, 'expectedId') and result['status'] == 'cancelled':
                return reply(result)
    except (ValueError, RecursionError):
        pass
    return reply({'error': 'workflow_mismatch'})
