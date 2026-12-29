'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const script = path.resolve(__dirname, '../deploy/apply-add-positions.py');
const syncScript = path.resolve(__dirname, '../deploy/apply-position-sync.py');
const searchScript = path.resolve(__dirname, '../deploy/apply-permission-search.py');
const transparentScript = path.resolve(__dirname, '../deploy/apply-brand-transparent.py');
const titleScript = path.resolve(__dirname, '../deploy/apply-platform-name.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const bridge = `import importlib.util, json, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('add_positions', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
exec(sys.stdin.buffer.read().decode('utf-8'))
`;

function invoke(code, publisher = script) {
  const result = spawnSync(python, ['-c', bridge, publisher], { input: code, encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const model = String.raw`
if 'css/brand-logo.css' in m.PUBLIC:
    receipt = 'BRAND_TRANSPARENT_OK'
elif 'js/permission.js' in m.PUBLIC:
    receipt = 'PERMISSION_SEARCH_OK'
elif 'manifest.json' in m.PUBLIC:
    receipt = 'PLATFORM_NAME_OK'
else:
    receipt = 'POSITION_SYNC_OK' if 'login.html' in m.PUBLIC else 'ADD_POSITIONS_OK'
def write(root, name, content):
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    return target

`;

const publish = String.raw`
with tempfile.TemporaryDirectory(prefix='add-positions-publish-test-') as directory:
    root = pathlib.Path(directory)
    m.APP = m.workbench.APP = root / 'app'
    m.rel.HOLD = root / 'hold'
    backup = root / 'backup'
    backup.mkdir()
    files = list(m.FILES)
    current = {name: ('original ' + name).encode() for name in files}
    candidates = {name: ('candidate ' + name).encode() for name in files}
    for name, content in current.items():
        write(m.APP, name, content)
    config = write(m.APP, 'server/config.json', b'synthetic private settings')
    events = []

    def forbidden(*args, **kwargs):
        raise AssertionError('real service operation attempted')

    def replace(target, content, gid, expected):
        assert gid == 71 and target.read_bytes() == expected
        target.write_bytes(content)
        name = target.relative_to(m.APP).as_posix()
        events.append([name, content == candidates[name]])

    def get(origin, route):
        assert origin == m.resume.ORIGIN
        if route in ('/api/data/snapshot.json', '/api/hr/features', '/api/hr/recruitment', '/api/hr/training'):
            return 401, b'{}'
        if route == '/login.html' and 'login.html' not in m.PUBLIC:
            return 200, b'existing login'
        if route == '/' + m.quote(m.HTML):
            return 404, b''
        name = route[1:]
        assert name in current and name in m.PUBLIC
        return 200, b'wrong HTTP response' if fail and name == 'index.html' else (m.APP / name).read_bytes()

    m.helper.run = m.resume.helper.run = forbidden
    m.helper.get = get
    m.resume.health = lambda: None
    m.resume.process_state = lambda: '123'
    m.rel.timer_state = lambda: 'enabled-active'
    m.rel.protected_source = lambda target, gid: None
    m.resume.atomic_install = replace
    m.base.sync_parent = lambda path: None
    m.resume.save_release(backup, current, {}, {})
    try:
        result = m.publish(current, candidates, 71, '123', 'enabled-active', backup)
        assert not fail and result['status'] == receipt and result['serviceRestarted'] is False
        assert result['installedFiles'] == files
    except m.Refused:
        assert fail
    assert (backup / receipt).exists() == (not fail)
    assert (backup / 'APPLICATION_ROLLED_BACK').exists() == fail
    assert config.read_bytes() == b'synthetic private settings'
    for name, content in (current if fail else candidates).items():
        assert (m.APP / name).read_bytes() == content
        assert (backup / 'previous-public-code' / name).read_bytes() == current[name]
    print(json.dumps(events))
`;

test('the position release installs the form before the index and rolls back if HTTP verification fails', () => {
  const files = ['js/employees.js', 'index.html', '人力资源管理系统开发架构.html'];
  const replacement = files.map(name => [name, true]);
  assert.deepEqual(invoke(model + '\nfail = False\n' + publish), replacement);
  assert.deepEqual(invoke(model + '\nfail = True\n' + publish), [...replacement, ...files.toReversed().map(name => [name, false])]);
});

test('position sync publishes one personnel script and both entry pages, with rollback on HTTP failure', () => {
  const files = ['js/employees.js', 'login.html', 'index.html', '人力资源管理系统开发架构.html'];
  const replacement = files.map(name => [name, true]);
  assert.deepEqual(invoke(model + '\nfail = False\n' + publish, syncScript), replacement);
  assert.deepEqual(invoke(model + '\nfail = True\n' + publish, syncScript), [...replacement, ...files.toReversed().map(name => [name, false])]);
});

test('permission search only replaces its script, the index version and offline HTML with rollback on verification failure', () => {
  const files = ['js/permission.js', 'index.html', '人力资源管理系统开发架构.html'];
  const replacement = files.map(name => [name, true]);
  assert.deepEqual(invoke(model + '\nfail = False\n' + publish, searchScript), replacement);
  assert.deepEqual(invoke(model + '\nfail = True\n' + publish, searchScript), [...replacement, ...files.toReversed().map(name => [name, false])]);
});

test('transparent logo styling installs before page references and restores the prior files on failure', () => {
  const files = ['css/brand-logo.css', 'login.html', 'index.html', '人力资源管理系统开发架构.html'];
  const replacement = files.map(name => [name, true]);
  assert.deepEqual(invoke(model + '\nfail = False\n' + publish, transparentScript), replacement);
  assert.deepEqual(invoke(model + '\nfail = True\n' + publish, transparentScript), [...replacement, ...files.toReversed().map(name => [name, false])]);
});

test('the platform name release verifies all public labels and restores only its own files on failure', () => {
  const files = ['js/app.js', 'js/admin.js', 'js/ai.js', 'js/feishu.js', 'manifest.json', 'status.html',
    'login.html', 'index.html', 'sw.js', '人力资源管理系统开发架构.html'];
  const replacement = files.map(name => [name, true]);
  assert.deepEqual(invoke(model + '\nfail = False\n' + publish, titleScript), replacement);
  assert.deepEqual(invoke(model + '\nfail = True\n' + publish, titleScript), [...replacement, ...files.toReversed().map(name => [name, false])]);
});
