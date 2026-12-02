'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const script = path.resolve(__dirname, '../deploy/enable-all-building-recruitment.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const bridge = `import importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('recruitment_activation', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
exec(sys.stdin.buffer.read().decode('utf-8'))
`;

function invoke(code) {
  const result = spawnSync(python, ['-c', bridge, script], { input: code, encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
}

test('recruitment activation requires existing all-building training and only changes recruitment', () => {
  invoke(String.raw`
before = {'mysql': {'password': 'synthetic'}, 'hrDevelopment': {'training': True, 'recruitment': False, 'other': True}}
raw = json.dumps(before).encode()
after = json.loads(m.activation(raw))
assert after == {**before, 'hrDevelopment': {**before['hrDevelopment'], 'recruitment': True}}
for changed in ({'training': False}, {'training': 1}, {'pilotBuildings': ['example']}, {'recruitment': 0}):
    broken = {**before, 'hrDevelopment': {**before['hrDevelopment'], **changed}}
    try:
        m.activation(json.dumps(broken).encode())
    except m.Refused:
        pass
    else:
        raise AssertionError('invalid recruitment activation accepted')
for value in ('http://example.test', 'https://u:p@example.test', 'https://example.test/app', 'https://example.test?x', 'https://example.test/#'):
    try:
        m.https_origin(value)
    except m.Refused:
        pass
    else:
        raise AssertionError('invalid HTTPS origin accepted')
assert m.https_origin('https://192.0.2.10') == ('192.0.2.10', 443)
print('ok')
`);
});

test('recruitment HTTPS preflight verifies TLS identity, pinned script, and anonymous boundaries without redirects', () => {
  invoke(String.raw`
origin = ('192.0.2.10', 443)
script = b'synthetic public JS'
digest = m.training.rel.raw_hash(script)
status = json.dumps({'ok': True, 'setupRequired': False, 'storage': {'backend': 'mysql', 'model': 'relational', 'readOnly': False}}).encode()
paths = ('/api/auth/status', '/js/hr-development.js', *m.training.ROUTES)
receipts = dict(zip(paths, [(200, status), (200, script), (401, b'{}'), (401, b'{}'), (401, b'{}')]))
seen = []
class FixtureHTTPS:
    def __init__(self, host, port, *, context, timeout):
        assert (host, port) == origin and timeout > 0
        assert context.verify_mode == m.ssl.CERT_REQUIRED and context.check_hostname
    def request(self, method, route, *, headers):
        assert method == 'GET' and headers['Accept-Encoding'] == 'identity' and 'Authorization' not in headers
        self.route = route
        seen.append(route)
    def getresponse(self):
        self.status, self.body = receipts[self.route]
        return self
    def read(self, limit):
        assert limit > 0
        return self.body
    def close(self):
        pass

m.http.client.HTTPSConnection = FixtureHTTPS
m.check_https(origin, digest)
assert seen == list(paths)
for route, wrong in (('/api/auth/status', (301, b'')), ('/api/auth/status', (200, b'{}')),
                     ('/js/hr-development.js', (200, b'wrong bytes')), (m.training.ROUTES[-1], (200, b'{}'))):
    original = receipts[route]
    receipts[route] = wrong
    try:
        m.check_https(origin, digest)
    except m.Refused:
        pass
    else:
        raise AssertionError('invalid HTTPS evidence accepted')
    receipts[route] = original
print('ok')
`);
});
