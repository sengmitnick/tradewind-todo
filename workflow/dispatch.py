"""Lingzhu code node. Bind question to USER_INPUT and accountId to the read-only system account_id."""
import json
import re
from datetime import datetime


FIELDS = {
    'prepare': {'operationId'},
    'schedule': {'requestId', 'content', 'sendAt'},
    'list': {'limit', 'cursor', 'status'},
    'cancel': {'id'},
}
STATUSES = ('queued', 'sending', 'sent', 'opened', 'failed', 'uncertain', 'cancelled')


def text(value, maximum, error):
    if (not isinstance(value, str) or not value.strip() or len(value) > maximum
            or re.search(r'[\x00-\x1f\x7f]', value)):
        raise ValueError(error)
    return value


def recipient(value):
    if isinstance(value, str) and value.startswith('"'):
        try:
            value = json.loads(value)
        except ValueError:
            raise ValueError('invalid_account_id')
    value = text(value, 256, 'invalid_account_id')
    if '"' in value or value != value.strip():
        raise ValueError('invalid_account_id')
    return value


def instant(value):
    if not isinstance(value, str) or not re.fullmatch(
            r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})', value):
        raise ValueError('invalid_send_at')
    try:
        datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        raise ValueError('invalid_send_at')
    # Preserve the original timestamp even when retrying after it became due.
    return value


def marked(body):
    return 'TRADEWIND_RESULT\n' + json.dumps(body, ensure_ascii=False, separators=(',', ':'))


async def main(args):
    out = dict(route='error', operationId='', requestId='', content='', sendAt='',
               accountId='', cursor='', status='', limit=50, id='', reply='')
    try:
        account = recipient(args.params.get('accountId'))
        question = args.params.get('question')
        if question == '查询':
            return dict(out, route='probe', reply=marked({'protocol': 'tradewind-reminders-v1'}))
        if not isinstance(question, str):
            raise ValueError('invalid_workflow_input')
        try:
            command = json.loads(question)
        except (ValueError, RecursionError):
            raise ValueError('invalid_workflow_input')
        if not isinstance(command, dict):
            raise ValueError('invalid_workflow_input')
        op = command.get('op')
        if not isinstance(op, str) or op not in FIELDS:
            raise ValueError('unknown_operation')
        if command.keys() - FIELDS[op] - {'op', 'accountId'}:
            raise ValueError('invalid_workflow_input')
        if 'accountId' in command and recipient(command['accountId']) != account:
            raise ValueError('account_mismatch')
        out['accountId'] = account
        if op == 'prepare':
            out['operationId'] = text(command.get('operationId'), 128, 'invalid_input')
        elif op == 'schedule':
            out['requestId'] = text(command.get('requestId'), 256, 'invalid_request_id')
            content = command.get('content')
            if (not isinstance(content, str) or not content.strip() or len(content) > 256
                    or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', content)):
                raise ValueError('invalid_content')
            out['content'] = content
            out['sendAt'] = instant(command.get('sendAt'))
        elif op == 'list':
            limit = command.get('limit', 50)
            if type(limit) is not int or not 1 <= limit <= 100:
                raise ValueError('invalid_limit')
            out['limit'] = limit
            if 'status' in command:
                if command['status'] not in STATUSES:
                    raise ValueError('invalid_status')
                out['status'] = command['status']
            if 'cursor' in command:
                out['cursor'] = text(command['cursor'], 2200, 'invalid_cursor')
                op = 'listPage'
        else:
            out['id'] = text(command.get('id'), 256, 'invalid_input')
        out['route'] = op
    except ValueError as error:
        out['reply'] = marked({'error': str(error)})
    return out
