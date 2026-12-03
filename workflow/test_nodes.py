import asyncio
import json
import unittest
from types import SimpleNamespace

import dispatch
import format_reply


def invoke(node, **params):
    return asyncio.run(node.main(SimpleNamespace(params=params)))


def command(op, account='current-user', **fields):
    return invoke(dispatch, question=json.dumps(dict(op=op, **fields)), accountId=account)


def body(node_output):
    marker, raw = node_output['reply'].split('\n', 1)
    assert marker == 'TRADEWIND_RESULT'
    return json.loads(raw)


class WorkflowNodes(unittest.TestCase):
    def test_probe_and_invalid_input_are_terminal_routes(self):
        inputs = [('查询', 'probe'), ('', 'error'), ('{}', 'error'), ('not json', 'error'),
                  ('[]', 'error'), ('{"op":"delete"}', 'error'), ('{"op":[]}', 'error')]
        for question, route in inputs:
            with self.subTest(question=question):
                result = invoke(dispatch, question=question, accountId='signed-in')
                self.assertEqual(result['route'], route)
                if route == 'probe':
                    self.assertEqual(body(result), {'protocol': 'tradewind-reminders-v1'})
                else:
                    self.assertIn('error', body(result))

    def test_scope_comes_from_account_node(self):
        for account in [None, '', '  ', 'x\n', '"', 42]:
            result = command('list', account, accountId='supplied')
            self.assertEqual((result['route'], body(result)['error']), ('error', 'invalid_account_id'))
        for op in dispatch.FIELDS:
            result = command(op, accountId='other-user')
            self.assertEqual((result['route'], body(result)['error']), ('error', 'account_mismatch'))
        for override in [{'agentId': 'different-app'}, {'developerSk': 'caller-value'}]:
            self.assertEqual(command('list', **override)['route'], 'error')
        result = command('list', '"signed-in"', accountId='"signed-in"')
        self.assertEqual((result['route'], result['accountId']), ('list', 'signed-in'))

    def test_prepare_schedule_and_retry(self):
        before = command('prepare', operationId='voice-turn-1')
        self.assertEqual(before['route'], 'prepare')
        self.assertEqual(before['operationId'], 'voice-turn-1')
        issued = body(invoke(format_reply, op='prepare', requestId='opaque-ticket'))
        fields = dict(requestId=issued['requestId'], content='带上\n门卡', sendAt='2024-05-12T08:30:00+08:00')
        first = command('schedule', **fields)
        retry = command('schedule', **fields)
        self.assertEqual(first['route'], 'schedule')
        self.assertEqual(first, retry)
        self.assertEqual(first['sendAt'], fields['sendAt'])
        result = dict(id='r1', status='sent', sendAt='2024-05-12T00:30:00Z', requestId='opaque-ticket')
        self.assertEqual(body(invoke(format_reply, op='schedule', expectedRequestId='opaque-ticket', **result)), result)
        self.assertEqual(body(invoke(format_reply, op='schedule', expectedRequestId='other-ticket', **result)),
                         {'error': 'workflow_mismatch'})
        for invalid in [dict(requestId=''), dict(sendAt='明天'), dict(sendAt='2026-02-30T00:00:00Z'),
                        dict(sendAt=None), dict(content='   ')]:
            self.assertEqual(command('schedule', **dict(fields, **invalid))['route'], 'error')

    def test_list_pagination_and_row_boundary(self):
        first = command('list', limit=1, status='queued')
        page = command('list', limit=1, status='queued', cursor='next-token')
        self.assertEqual((first['route'], first['cursor']), ('list', ''))
        self.assertEqual((page['route'], page['limit'], page['status'], page['cursor']),
                         ('listPage', 1, 'queued', 'next-token'))
        for invalid in [dict(limit=False), dict(limit=0), dict(limit=101), dict(cursor=''), dict(status='wrong')]:
            self.assertEqual(command('list', **invalid)['route'], 'error')

        row = dict(accountId='current-user', agentId='demo', requestId='req', id='item', content='签到',
                   status='queued', canCancel=True, createdAt='2026-01-01T00:00:00Z', sendAt='2026-01-02T00:00:00Z')
        def render(items, cursor):
            return body(invoke(format_reply, op='list', currentAccountId='current-user', items=items, nextCursor=cursor))
        self.assertEqual(render([row], 'next-token'), {'items': [row], 'nextCursor': 'next-token'})
        self.assertEqual(render(json.dumps([row]), ''), {'items': [row], 'nextCursor': ''})
        self.assertEqual(render([json.dumps(row)], ''), {'items': [row], 'nextCursor': ''})
        self.assertEqual(render([json.dumps(dict(row, accountId='other-user'))], ''), {'error': 'account_mismatch'})
        self.assertEqual(render(['invalid JSON'], ''), {'error': 'workflow_mismatch'})
        self.assertEqual(render([], ''), {'items': [], 'nextCursor': ''})
        self.assertEqual(render(None, ''), {'error': 'workflow_mismatch'})
        self.assertEqual(render([], None), {'error': 'workflow_mismatch'})
        self.assertEqual(render([dict(row, accountId='other-user')], ''), {'error': 'account_mismatch'})
        self.assertEqual(render([dict(row, canCancel='false')], ''), {'error': 'workflow_mismatch'})

    def test_cancel_selected_id_and_only_report_confirmed_results(self):
        self.assertEqual(command('cancel', id='specific')['id'], 'specific')
        self.assertEqual(command('cancel', id='specific')['route'], 'cancel')
        self.assertEqual(command('cancel', index=1)['route'], 'error')
        result = dict(id='specific', status='cancelled', sendAt='2026-01-02T00:00:00Z')
        self.assertEqual(body(invoke(format_reply, op='cancel', expectedId='specific', **result)), result)
        for invalid in [dict(id='other'), dict(status='queued')]:
            self.assertEqual(body(invoke(format_reply, op='cancel', expectedId='specific', **dict(result, **invalid))),
                             {'error': 'workflow_mismatch'})
        for op in ['prepare', 'schedule', 'list', 'cancel']:
            self.assertIn('error', body(invoke(format_reply, op=op)))
            self.assertEqual(body(invoke(format_reply, op=op, error='cannot_cancel')), {'error': 'cannot_cancel'})
            self.assertEqual(body(invoke(format_reply, op=op, error={'message': 'private provider detail'})),
                             {'error': 'workflow_error'})


if __name__ == '__main__':
    unittest.main()
