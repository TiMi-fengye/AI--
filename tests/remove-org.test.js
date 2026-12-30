'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('the chart module, references, navigation and exclusive styles have been removed', () => {
  assert.equal(fs.existsSync(path.join(root, 'js/org.js')), false);
  for (const name of ['index.html', 'status.html', 'js/app.js', 'js/workbench.js', 'css/style.css', 'css/workbench.css']) {
    assert.doesNotMatch(read(name), /组织架构|js\/org\.js|\bOrg\.|["']org["']|\.org-/);
  }
  const index = read('index.html');
  for (const name of ['js/store.js', 'js/auth.js', 'js/app.js', 'js/workbench.js', 'css/style.css', 'css/workbench.css']) {
    assert.ok(index.includes(name + '?v=20261230-nav'));
  }
  assert.match(read('sw.js'), /personnel-v9-navigation/);
});

const model = String.raw`
import importlib.util, json, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('remove_org', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)

def rejected(action):
    try:
        action()
    except m.Refused:
        return
    raise AssertionError('unexpected acceptance')

def restore(target, content, gid):
    assert not target.exists() and target == m.APP / m.RETIRED and gid == 71
    target.write_bytes(content)

def replace(target, content, gid, expected):
    assert target.read_bytes() == expected and gid == 71
    target.write_bytes(content)

def get(origin, route):
    assert origin == m.resume.ORIGIN
    if route == '/login.html':
        return 200, b'login'
    if route == '/' + m.quote(m.HTML):
        return 404, b''
    if route.startswith('/api/'):
        return 401, b''
    name = route[1:]
    assert name in (*m.PUBLIC, m.RETIRED)
    if failure and name == m.RETIRED and not (m.APP / name).exists():
        return 200, b'stale'
    return (200, (m.APP / name).read_bytes()) if (m.APP / name).exists() else (404, b'')

m.helper.get = get
m.resume.health = lambda: None
m.resume.process_state = lambda: '123'
m.rel.timer_state = lambda: 'active'
m.base.protected_source = m.rel.protected_source = lambda target, gid, **kwargs: None
m.resume.atomic_install = replace
m.base.install_new = restore
m.base.sync_parent = lambda path: None

with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    m.APP = m.wb.APP = root / 'app'
    m.rel.HOLD = root / 'hold'
    source = root / 'source'
    backup = root / 'backup'
    backup.mkdir()
    original = {name: name.encode() + b'-old' for name in (*m.FILES, m.RETIRED)}
    after = {name: name.encode() + b'-new' for name in m.FILES}
    refs = ('css/style.css','css/workbench.css','js/store.js','js/auth.js','js/app.js','js/workbench.js')
    original['index.html'] = b'<script src="js/org.js?v=20261112org"></script>' + b''.join(
        b'src="' + name.encode() + b'?v=old"' for name in refs) + b'live-only'
    after['index.html'] = m.updated_index(original['index.html'])
    rejected(lambda: m.updated_index(after['index.html']))
    assert after['index.html'].endswith(b'live-only') and after['index.html'].count(b'20261230-nav') == len(refs)
    for name, content in original.items():
        write(m.APP / name, content)
    for name, content in after.items():
        write(source / name, content if name != 'index.html' else b'unrelated-dev-index')
    digests = lambda d: {name: m.rel.raw_hash(data) for name, data in d.items()}
    key = 'js/store.js'
    original[key] += b'\n'
    after[key] += b'\n'
    write(m.APP / key, original[key])
    write(source / key, after[key])
    patch = {'beforeSha256': digests(original)[key], 'afterSha256': digests(after)[key],
             'patches': [{'old': original[key].decode(), 'new': after[key].decode()}]}
    manifest = json.dumps({'schemaVersion': 1, 'before': digests(original), 'after': digests(after), 'patched': {key: patch},
                           'generatorSha256': 'a'*64}).encode()
    write(source / m.MANIFEST, manifest)
    rejected(lambda: m.load_release(source, 'f'*64))
    doc = m.load_release(source, m.rel.raw_hash(manifest))
    write(m.APP / m.RETIRED, b'foreign change')
    rejected(lambda: m.capture(source, doc, 71))
    write(m.APP / m.RETIRED, original[m.RETIRED])
    current, candidates = m.capture(source, doc, 71)
    assert current == original and candidates == {**after, m.RETIRED: None}
    m.resume.save_release(backup, current, {}, {})
    m.public_check(current)
    publish = lambda: m.publish(current, candidates, 71, '123', 'active', backup)
    if failure:
        rejected(publish)
    else:
        result = publish()
        assert result['removedFiles'] == [m.RETIRED] and result['serviceRestarted'] is False
    assert (backup / m.SUCCESS).exists() != failure
    assert (backup / 'APPLICATION_ROLLED_BACK').exists() == failure
    for name in original:
        assert (backup / 'previous-public-code' / name).read_bytes() == original[name]
    m.wb.state_matches(current if failure else candidates, 71)
`;

for (const fail of [false, true]) {
  test(fail ? 'retired script and previous files return if HTTP still serves the old asset'
    : 'only reviewed assets are replaced and the old script returns 404', () => {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['-c', 'failure = ' + (fail ? 'True' : 'False') + '\n' + model, path.join(root, 'deploy/apply-remove-org.py')],
      { encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
}
