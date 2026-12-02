'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const script = path.resolve(__dirname, '../deploy/apply-workbench-layout.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const bridge = `import importlib.util, json, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('workbench_layout', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
exec(sys.stdin.buffer.read().decode('utf-8'))
`;

function invoke(code) {
  const result = spawnSync(python, ['-c', bridge, script], { input: code, encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const model = String.raw`
def write(root, name, content):
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    return target

def rejected(action):
    try:
        action()
    except m.Refused:
        return
    raise AssertionError('unsafe release accepted')
`;

test('layout release checks raw asset baselines, canonical index anchors, and pinned preflight', () => {
  assert.equal(invoke(model + String.raw`
with tempfile.TemporaryDirectory(prefix='workbench-layout-release-test-') as directory:
    source = pathlib.Path(directory) / 'source'
    m.APP = m.workbench.APP = pathlib.Path(directory) / 'app'
    m.rel.protected_source = lambda path, gid, **kwargs: None
    current_index = b'<!-- old -->\r\n'
    expected_index = b'<!-- new -->\n'
    write(m.APP, 'index.html', current_index)
    write(m.APP, m.HTML, b'old architecture')
    write(source, m.HTML, b'new architecture')
    generator = b'if (process.argv[2] !== "--check") process.exit(1)\n'
    write(source, m.GENERATOR, generator)
    record = {'schemaVersion': 1, 'index': {'beforeSha256': m.rel.canonical_hash(current_index), 'afterSha256': m.rel.raw_hash(expected_index),
              'patches': [{'old': '<!-- old -->', 'new': '<!-- new -->'}]}, 'assets': {},
              'htmlSha256': m.rel.raw_hash(b'new architecture'), 'generatorSha256': m.rel.raw_hash(generator)}
    for name in m.ASSETS:
        original = b'/* old asset */\r\n'
        candidate = b'/* new asset */\r\n'
        write(m.APP, name, original)
        write(source, name, candidate)
        record['assets'][name] = {'beforeSha256': m.rel.raw_hash(original), 'afterSha256': m.rel.raw_hash(candidate)}
    raw = json.dumps(record).encode()
    manifest = write(source, m.MANIFEST, raw)
    actual, frozen = m.load_release(source, m.rel.raw_hash(raw))
    current, candidates = m.capture(source, actual, 71)
    assert current['index.html'] == current_index and candidates['index.html'] == expected_index
    m.preflight(source, actual, frozen, candidates)
    rejected(lambda: m.preflight(source, actual, frozen, {**candidates, 'js/workbench.js': b'const = ;'}))
    write(m.APP, 'css/workbench.css', b'/* old asset */\n')
    rejected(lambda: m.capture(source, actual, 71))
    write(m.APP, 'css/workbench.css', current['css/workbench.css'])
    write(source, 'js/workbench.js', b'/* new asset */\n')
    rejected(lambda: m.capture(source, actual, 71))
    manifest.write_bytes(raw + b' ')
    rejected(lambda: m.load_release(source, m.rel.raw_hash(raw)))
    manifest.write_bytes(json.dumps({**record, 'assets': {**record['assets'], 'server/config.json': {}}}).encode())
    rejected(lambda: m.load_release(source, m.rel.raw_hash(manifest.read_bytes())))
    manifest.write_bytes(json.dumps({**record, 'assets': {'js/workbench.js': record['assets']['js/workbench.js']}}).encode())
    rejected(lambda: m.load_release(source, m.rel.raw_hash(manifest.read_bytes())))
    manifest.write_bytes(json.dumps({**record, 'assets': {'css/workbench.css': record['assets']['css/workbench.css']}}).encode())
    styles, frozen = m.load_release(source, m.rel.raw_hash(manifest.read_bytes()))
    current, candidates = m.capture(source, styles, 71)
    assert set(current) == set(candidates) == {'css/workbench.css', 'index.html', m.HTML}
    m.preflight(source, styles, frozen, candidates)
print(json.dumps(True))
`), true);
});

const publish = String.raw`
with tempfile.TemporaryDirectory(prefix='workbench-layout-publish-test-') as directory:
    root = pathlib.Path(directory)
    m.APP = m.workbench.APP = root / 'app'
    m.rel.HOLD = root / 'hold'
    backup = root / 'backup'
    backup.mkdir()
    files = [name for name in m.FILES if not styles_only or name != 'js/workbench.js']
    current = {name: ('original ' + name).encode() for name in files}
    candidates = {name: ('candidate ' + name).encode() for name in files}
    for name, content in current.items():
        write(m.APP, name, content)
    existing_script = write(m.APP, 'js/workbench.js', b'untouched JavaScript') if styles_only else None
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
        if route == '/login.html':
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
        assert not fail and result['status'] == 'WORKBENCH_LAYOUT_OK' and result['serviceRestarted'] is False
        assert result['installedFiles'] == files
    except m.Refused:
        assert fail
    assert (backup / 'WORKBENCH_LAYOUT_OK').exists() == (not fail)
    assert (backup / 'APPLICATION_ROLLED_BACK').exists() == fail
    assert config.read_bytes() == b'synthetic private settings'
    if existing_script:
        assert existing_script.read_bytes() == b'untouched JavaScript'
        assert not (backup / 'previous-public-code/js/workbench.js').exists()
    for name, content in (current if fail else candidates).items():
        assert (m.APP / name).read_bytes() == content
        assert (backup / 'previous-public-code' / name).read_bytes() == current[name]
    print(json.dumps(events))
`;

test('layout publishes assets before the index and restores all previous files if live response validation fails', () => {
  const files = ['css/workbench.css', 'js/workbench.js', 'index.html', '人力资源管理系统开发架构.html'];
  const replacement = files.map(name => [name, true]);
  assert.deepEqual(invoke(model + '\nstyles_only = False\nfail = False\n' + publish), replacement);
  assert.deepEqual(invoke(model + '\nstyles_only = False\nfail = True\n' + publish), [...replacement, ...files.toReversed().map(name => [name, false])]);
});

test('a CSS-only layout release never replaces, backs up, or rolls back the existing script', () => {
  const files = ['css/workbench.css', 'index.html', '人力资源管理系统开发架构.html'];
  const replacement = files.map(name => [name, true]);
  assert.deepEqual(invoke(model + '\nstyles_only = True\nfail = False\n' + publish), replacement);
  assert.deepEqual(invoke(model + '\nstyles_only = True\nfail = True\n' + publish), [...replacement, ...files.toReversed().map(name => [name, false])]);
});
