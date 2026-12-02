'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const script = path.resolve(__dirname, '../deploy/enable-all-building-training.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const bridge = `import importlib.util, json, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('training_activation', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
exec(sys.stdin.buffer.read().decode('utf-8'))
`;

function invoke(code) {
  const result = spawnSync(python, ['-c', bridge, script], { input: code, encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('all-building training changes only the three reviewed configuration keys', () => {
  assert.equal(invoke(String.raw`
original = {
    'port': 18080, 'mysql': {'password': 'synthetic-password', 'port': 3306},
    'sms': {'enabled': False}, 'label': '\u7ec4\u7ec7',
    'hrDevelopment': {'training': False, 'recruitment': 'false', 'pilotBuildings': ['sample'], 'unrelated': [True, 1]}
}
raw = (json.dumps(original) + '\n').encode()
candidate = m.activation(raw)
expected = {**original, 'hrDevelopment': {'training': True, 'recruitment': False, 'unrelated': [True, 1]}}
assert json.loads(candidate) == expected and m.activation(candidate) == candidate
assert json.loads(m.activation(b'{"port":8080}')) == {'port': 8080, 'hrDevelopment': {'training': True, 'recruitment': False}}
for value in (b'{"hrDevelopment":{"recruitment":true}}', b'{"hrDevelopment":{"recruitment":0}}',
              b'{"hrDevelopment":{"recruitment":"true"}}', b'{"hrDevelopment":{},"hrDevelopment":{}}',
              b'{"hrDevelopment":[]}', b'{"nonFinite": NaN}'):
    try:
        m.activation(value)
    except m.Refused:
        pass
    else:
        raise AssertionError('unexpected configuration accepted')
print('ok')
`), 'ok');
});

test('training preflight uses the running service to refuse conflicting feature overrides', () => {
  assert.equal(invoke(String.raw`
values = {'User': 'hrsystem', 'ActiveState': 'active', 'MainPID': '123'}
environment = {'HR_PORT': '18080', 'HR_MYSQL_PASSWORD': 'synthetic-password'}
m.helper.system_value = values.__getitem__
m.rel.service_environment = lambda: environment
assert m.runtime() == ('123', '18080')
environment.update(HR_TRAINING_ENABLED='true', HR_RECRUITMENT_ENABLED='false')
assert m.runtime() == ('123', '18080')
for key, value in (('HR_TRAINING_ENABLED', 'false'), ('HR_RECRUITMENT_ENABLED', 'true'), ('HR_DEVELOPMENT_PILOT_BUILDINGS', '["sample"]')):
    old = environment.get(key)
    environment[key] = value
    try:
        m.runtime()
    except m.Refused:
        pass
    else:
        raise AssertionError('conflicting override accepted')
    if old is None:
        del environment[key]
    else:
        environment[key] = old
print('ok')
`), 'ok');
});

const publish = String.raw`
import contextlib
with tempfile.TemporaryDirectory(prefix='hr-training-activation-test-') as folder:
    root = pathlib.Path(folder)
    m.CONFIG = root / 'config.json'
    m.BACKUP_LOCK = root / 'synthetic-lock'
    original = m.Config(b'{"hrDevelopment":{"training":false,"recruitment":false}}\n', owner, 71, 0o640, (1, 10))
    candidate = m.activation(original.raw)
    m.CONFIG.write_bytes(original.raw)
    events = []
    state = {'config': original, 'active': True, 'pid': '100', 'lock': False}

    @contextlib.contextmanager
    def lock(path):
        assert path == m.BACKUP_LOCK
        state['lock'] = True
        try:
            yield
        finally:
            state['lock'] = False

    def runtime():
        assert state['active']
        return state['pid'], '18080'

    def command(args):
        assert state['lock'] and args in (['systemctl', 'start', m.SERVICE], ['systemctl', 'stop', m.SERVICE])
        events.append(args[1])
        state['active'] = args[1] == 'start'
        if state['active']:
            state['pid'] = str(int(state['pid']) + 1)

    def read_config(uid):
        assert uid == 70 and m.CONFIG.read_bytes() == state['config'].raw
        return state['config']

    def replace(uid, expected, raw, attempts):
        assert state['lock'] and not state['active'] and read_config(uid) == expected
        next_config = m.Config(raw, expected.uid, expected.gid, expected.mode, (1, expected.identity[1] + 1))
        attempts.append(next_config)
        m.CONFIG.write_bytes(raw)
        state['config'] = next_config
        events.append('replace')
        return next_config

    def backup(expected):
        assert expected == original and state['lock'] and state['active']
        (root / 'private-backup').write_bytes(expected.raw)
        events.append('backup')

    def health(port):
        assert port == 18080 and state['active']
        events.append('health')
        if failure == 'health' and state['config'].raw == candidate:
            raise m.Refused('synthetic post-restart failure')

    def external():
        assert state['active'] and state['lock']
        events.append('https')
        if state['config'].raw == candidate:
            raise m.Refused('synthetic public TLS failure')

    m.rel.MaintenanceLock = lock
    m.rel.timer_state = lambda: {'active': 'active', 'enabled': 'enabled'}
    m.base.require_absent = lambda path: None
    m.verified_release = lambda gid: events.append('reviewed')
    m.runtime = runtime
    m.helper.run = command
    m.helper.system_value = lambda key: 'active' if state['active'] else 'inactive'
    m.backup_config = backup
    m.read_config = read_config
    m.replace_config = replace
    m.health = health
    try:
        options = {'external_check': external, 'receipt': 'HR_RECRUITMENT'} if failure == 'https' else {}
        m.apply(70, 71, original, candidate, m.rel.timer_state(), '100', 18080, **options)
        assert not failure
    except m.Refused as error:
        assert failure and str(error) == options.get('receipt', 'HR_TRAINING') + '_ROLLED_BACK'

    assert state['active'] and not state['lock']
    assert read_config(70).raw == (original.raw if failure else candidate)
    assert read_config(70)[1:4] == original[1:4]
    assert (root / 'private-backup').read_bytes() == original.raw
    print(json.dumps(events))
`;

test('training activation backs up configuration, restarts, and verifies the existing service', () => {
  assert.deepEqual(JSON.parse(invoke('owner = 0\nfailure = False\n' + publish)), [
    'reviewed', 'backup', 'stop', 'replace', 'start', 'health', 'reviewed'
  ]);
});

test('failed training activation restores a service-owned configuration and starts the previous settings', () => {
  assert.deepEqual(JSON.parse(invoke("owner = 70\nfailure = 'health'\n" + publish)), [
    'reviewed', 'backup', 'stop', 'replace', 'start', 'health', 'stop', 'replace', 'start', 'health', 'reviewed'
  ]);
});

test('the shared activation flow checks HTTPS before mutation and after restart and restores locally on HTTPS failure', () => {
  assert.deepEqual(JSON.parse(invoke("owner = 70\nfailure = 'https'\n" + publish)), [
    'reviewed', 'https', 'backup', 'stop', 'replace', 'start', 'health', 'reviewed', 'https', 'stop', 'replace', 'start', 'health', 'reviewed'
  ]);
});
