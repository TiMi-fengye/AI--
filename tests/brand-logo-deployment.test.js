'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const script = path.resolve(__dirname, '../deploy/apply-brand-logo.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const bridge = `import importlib.util, json, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('brand_logo', sys.argv[1])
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

test('logo release pins reviewed anchors, raw static assets, and the generator before execution', () => {
  assert.equal(invoke(model + String.raw`
import types
with tempfile.TemporaryDirectory(prefix='brand-logo-release-test-') as directory:
    root = pathlib.Path(directory)
    m.APP = root / 'app'
    source = root / 'source'
    m.rel.protected_source = lambda target, gid, **kwargs: None
    document = {'schemaVersion': 1, 'patched': {}}
    for name in m.PATCHED:
        before = ('before ' + name + '\r\n').encode()
        after = ('after ' + name + '\n').encode()
        write(m.APP, name, before)
        document['patched'][name] = {'beforeSha256': m.rel.canonical_hash(before), 'afterSha256': m.rel.raw_hash(after),
                                     'patches': [{'old': 'before ' + name, 'new': 'after ' + name}]}
    (m.APP / 'css').mkdir()
    write(m.APP, m.HTML, b'previous HTML')
    assets = [(m.CSS, 'cssSha256', b'raw brand style\r\n'), (m.HTML, 'htmlSha256', b'new offline HTML'),
              (m.GENERATOR, 'generatorSha256', b'// reviewed generator')]
    for name, field, content in assets:
        write(source, name, content)
        document[field] = m.rel.raw_hash(content)
    manifest = json.dumps(document).encode()
    target = write(source, m.MANIFEST, manifest)
    digest = m.rel.raw_hash(manifest)
    loaded, raw = m.load_release(source, digest)
    current, candidates = m.capture(source, loaded, 71)
    assert raw == manifest and current[m.CSS] is None and candidates[m.CSS] == assets[0][2]
    assert all(candidates[name] == ('after ' + name + '\n').encode() for name in m.PATCHED)
    calls = []
    m.subprocess.run = lambda args, **options: calls.append((args, options)) or types.SimpleNamespace(returncode=0)
    m.preflight(source, loaded, raw, candidates)
    args, options = calls[0]
    assert args == ['node', '-', '--check'] and options['input'] == assets[2][2] and options['cwd'] == source / 'scripts'
    assert not any(key.startswith('HR_') for key in options['env'])
    write(source, m.GENERATOR, b'unreviewed executable')
    rejected(lambda: m.preflight(source, loaded, raw, candidates))
    assert len(calls) == 1
    write(source, m.CSS, b'raw brand style\n')
    rejected(lambda: m.capture(source, loaded, 71))
    target.write_bytes(manifest + b' ')
    rejected(lambda: m.load_release(source, digest))
    unknown = json.dumps({**document, 'patched': {**document['patched'], 'server/config.json': {}}}).encode()
    target.write_bytes(unknown)
    rejected(lambda: m.load_release(source, m.rel.raw_hash(unknown)))
print(json.dumps(True))
`), true);
});

const publish = String.raw`
with tempfile.TemporaryDirectory(prefix='brand-logo-publish-test-') as directory:
    root = pathlib.Path(directory)
    m.APP = root / 'app'
    m.rel.HOLD = root / 'hold'
    backup = root / 'recovery'
    backup.mkdir()
    original = {name: None if name == m.CSS else ('before ' + name).encode() for name in m.FILES}
    candidate = {name: ('after ' + name).encode() for name in m.FILES}
    for name, content in original.items():
        if content is not None:
            write(m.APP, name, content)
    (m.APP / 'css').mkdir()
    config = write(m.APP, 'server/config.json', b'synthetic private config')
    events = []

    def refuse(*args, **kwargs):
        raise AssertionError('non-static service operation attempted')

    def protection(target, gid, **kwargs):
        assert gid == 71 and target.relative_to(m.APP).as_posix() in m.FILES and target.is_file()

    def install(target, content, gid, expected):
        assert gid == 71 and target.read_bytes() == expected
        name = target.relative_to(m.APP).as_posix()
        target.write_bytes(content)
        events.append(('patch', name, content == candidate[name]))

    def install_css(target, content, gid, on_created):
        assert target == m.APP / m.CSS and not target.exists() and gid == 71
        target.write_bytes(content)
        on_created('synthetic identity')
        events.append(('add', m.CSS))

    def remove_css(target, content, gid, identity):
        assert target == m.APP / m.CSS and target.read_bytes() == content and gid == 71 and identity == 'synthetic identity'
        target.unlink()
        events.append(('remove', m.CSS))

    def public(origin, route):
        assert origin == m.resume.ORIGIN
        if route.startswith('/api/'):
            return 401, b'{}'
        name = m.urllib.parse.unquote(route[1:])
        if name == m.HTML:
            return 404, b''
        assert name in (*m.PATCHED, m.CSS)
        if failure and name == m.CSS:
            return 200, b'wrong live CSS'
        return 200, (m.APP / name).read_bytes()

    m.helper.run = m.resume.helper.run = refuse
    m.helper.get = public
    m.resume.health = lambda: None
    m.resume.process_state = lambda: '123'
    m.rel.timer_state = lambda: {'enabled': 'enabled', 'active': 'active'}
    m.rel.protected_source = protection
    m.resume.atomic_install = install
    m.base.install_new = install_css
    m.base.remove_new = remove_css
    m.base.sync_parent = lambda path: None
    m.resume.save_release(backup, {name: content for name, content in original.items() if content is not None}, candidate, {})
    try:
        result = m.publish(original, candidate, 71, '123', m.rel.timer_state(), backup)
        assert not failure and result['status'] == 'HR_BRAND_LOGO_OK' and result['serviceRestarted'] is False
    except m.Refused:
        assert failure

    expected = original if failure else candidate
    for name, content in expected.items():
        target = m.APP / name
        assert not target.exists() if content is None else target.read_bytes() == content
    assert config.read_bytes() == b'synthetic private config'
    assert (backup / 'previous-public-code' / 'login.html').read_bytes() == original['login.html']
    assert (backup / 'HR_BRAND_LOGO_OK').exists() == (not failure)
    assert (backup / 'APPLICATION_ROLLED_BACK').exists() == failure
    assert not (backup / 'ROLLBACK_NEEDS_ATTENTION').exists()
    print(json.dumps(events))
`;

const css = 'css/brand-logo.css';
const html = '人力资源管理系统开发架构.html';
const install = [['add', css], ['patch', 'login.html', true], ['patch', 'index.html', true], ['patch', html, true]];

test('logo publication installs the stylesheet before both pages without restarting the service', () => {
  assert.deepEqual(invoke(model + '\nfailure = False\n' + publish), install);
});

test('logo publication rolls back pages and offline document before removing a failed stylesheet', () => {
  assert.deepEqual(invoke(model + '\nfailure = True\n' + publish), [
    ...install, ['patch', html, false], ['patch', 'index.html', false], ['patch', 'login.html', false], ['remove', css]
  ]);
});
