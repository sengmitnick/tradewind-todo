import json
import unittest
from pathlib import Path

DIRECTORY = Path(__file__).resolve().parent
BRANCHES = {
    'prepare': 'prepareReminder', 'schedule': 'scheduleReminder', 'list': 'listReminders',
    'listPage': 'listReminders', 'cancel': 'cancelReminder',
}
# Published resource IDs from the marketplace, shared across consumer workspaces.
MARKET_PLUGIN = '7714184755045990400'
MARKET_TOOLS = {
    'prepareReminder': '7714204975215149056', 'scheduleReminder': '7714204975202566144',
    'listReminders': '7714209086073470976', 'cancelReminder': '7714243476090519552',
}


def bindings(node):
    return {p['name']: p['input']['value'] for p in node['data']['inputs']['inputParameters'] or []}


def reference(binding):
    assert binding['type'] == 'ref'
    source = binding['content']
    return source['blockID'], source['name']


def literal(binding):
    assert binding['type'] == 'literal'
    return binding['content']


class CanvasBlueprint(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        blueprint = json.loads((DIRECTORY / 'blueprint.json').read_text())
        cls.nodes = {n['id']: n for n in blueprint['nodes']}
        cls.edges = blueprint['edges']
        cls.dispatch_code = (DIRECTORY / 'dispatch.py').read_text()
        cls.format_code = (DIRECTORY / 'format_reply.py').read_text()

    def only(self, predicate):
        matches = [n for n in self.nodes.values() if predicate(n)]
        self.assertEqual(len(matches), 1)
        return matches[0]

    def target(self, node, port=None):
        targets = [e['targetNodeID'] for e in self.edges
                   if e['sourceNodeID'] == node['id'] and e.get('sourcePortID') == port]
        self.assertEqual(len(targets), 1, (node['id'], port))
        return self.nodes[targets[0]]

    def test_input_identity_credentials_and_selector(self):
        start = self.only(lambda n: n['type'] == '1')
        config = self.target(start)
        self.assertTrue(all(n['data']['nodeMeta']['title'] != 'get_account_info' for n in self.nodes.values()))
        groups = config['data']['inputs']['mergeGroups']
        self.assertEqual({g['name']: [literal(v['value']) for v in g['variables']] for g in groups}, {
            'agentId': ['YOUR_AIUI_AGENT_ID'], 'developerSk': ['YOUR_ROKID_DEVELOPER_SK'],
        })
        dispatch = self.target(config)
        self.assertEqual(dispatch['data']['inputs']['code'], self.dispatch_code)
        inputs = bindings(dispatch)
        self.assertEqual(set(inputs), {'question', 'accountId'})
        self.assertEqual(reference(inputs['question']), (start['id'], 'USER_INPUT'))
        account = inputs['accountId']
        self.assertEqual(account['type'], 'ref')
        self.assertEqual(account['content']['source'], 'global_variable_system')
        self.assertEqual(account['content']['path'], ['account_id'])
        selector = self.target(dispatch)
        self.assertEqual(selector['type'], '8')

    def test_every_route_uses_the_market_tool_and_its_own_output(self):
        selector = self.only(lambda n: n['type'] == '8')
        dispatch = self.only(lambda n: n['data'].get('inputs', {}).get('code') == self.dispatch_code)
        config = self.only(lambda n: n['type'] == '32')
        merge = self.target(selector, 'false')
        self.assertEqual(reference(bindings(merge)['fallback']), (dispatch['id'], 'reply'))
        end = self.target(merge)
        self.assertEqual(end['type'], '2')
        self.assertEqual(reference(bindings(end)['output']), (merge['id'], 'reply'))
        self.assertTrue(end['data']['inputs']['streamingOutput'])

        observed = {}
        for i, branch in enumerate(selector['data']['inputs']['branches']):
            conditions = branch['condition']['conditions']
            self.assertEqual(len(conditions), 1)
            condition = conditions[0]
            self.assertEqual(condition['operator'], 1)
            self.assertEqual(reference(condition['left']['input']['value']), (dispatch['id'], 'route'))
            op = literal(condition['right']['input']['value'])
            plugin = self.target(selector, 'true' if i == 0 else 'true_' + str(i))
            self.assertEqual(plugin['type'], '4')
            api = {v['name']: literal(v['input']['value']) for v in plugin['data']['inputs']['apiParam']}
            self.assertEqual(api['pluginName'], '信风推送')
            self.assertEqual(api['pluginID'], MARKET_PLUGIN)
            self.assertEqual(api['apiID'], MARKET_TOOLS[BRANCHES[op]])
            observed[op] = plugin['data']['nodeMeta']['title'].split('（')[0]

            inputs = {k: reference(v) for k, v in bindings(plugin).items()}
            self.assertEqual(inputs.pop('agentId'), (config['id'], 'agentId'))
            if op != 'prepare':
                self.assertEqual(inputs.pop('developerSk'), (config['id'], 'developerSk'))
            expected = {'prepare': {'operationId'}, 'schedule': {'requestId', 'accountId', 'content', 'sendAt'},
                        'list': {'accountId', 'limit', 'status'}, 'listPage': {'accountId', 'limit', 'status', 'cursor'},
                        'cancel': {'accountId', 'id'}}[op]
            self.assertEqual(inputs, {k: (dispatch['id'], k) for k in expected})

            fmt = self.target(plugin)
            self.assertEqual(fmt['data']['inputs']['code'], self.format_code)
            b = bindings(fmt)
            self.assertEqual(literal(b.pop('op')), op)
            control = {'schedule': ('expectedRequestId', 'requestId'), 'cancel': ('expectedId', 'id'),
                       'list': ('currentAccountId', 'accountId'), 'listPage': ('currentAccountId', 'accountId')}.get(op)
            if control:
                self.assertEqual(reference(b.pop(control[0])), (dispatch['id'], control[1]))
            outputs = {item['name'] for item in plugin['data']['outputs']}
            self.assertEqual({k: reference(v) for k, v in b.items()}, {k: (plugin['id'], k) for k in outputs})
            self.assertEqual(self.target(fmt)['id'], merge['id'])
            self.assertEqual(reference(bindings(merge)[op]), (fmt['id'], 'reply'))
        self.assertEqual(observed, BRANCHES)
