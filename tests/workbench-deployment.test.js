'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const script = path.resolve(__dirname, '../deploy/apply-workbench.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const bridge = `import importlib.util, json, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('workbench_release', sys.argv[1])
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

test('workbench release pins exact inventory and validates JavaScript without executing it', () => {
  assert.equal(invoke(model + String.raw`
with tempfile.TemporaryDirectory(prefix='workbench-release-test-') as directory:
    root = pathlib.Path(directory)
    m.APP = root / 'app'
    source = root / 'source'
    m.rel.protected_source = lambda path, gid, **kwargs: None
    document = {'schemaVersion': 1, 'patched': {}, 'new': {}}
    for name in m.PATCHED:
        write(m.APP, name, b'// old\r\n')
        document['patched'][name] = {'beforeSha256': m.rel.raw_hash(b'// old\n'), 'afterSha256': m.rel.raw_hash(b'// fixed\n'),
                                     'patches': [{'old': '// old', 'new': '// fixed'}]}
    (m.APP / 'css').mkdir()
    write(m.APP, m.HTML, b'previous offline architecture')
    write(source, m.HTML, b'fixed offline architecture')
    document['htmlSha256'] = m.rel.raw_hash(b'fixed offline architecture')
    for name in m.NEW:
        content = b'throw new Error("syntax check must not execute this")\n' if name.endswith('.js') else b'/* raw style */\r\n'
        write(source, name, content)
        document['new'][name] = m.rel.raw_hash(content)
    generator = b'if (process.argv[2] !== "--check") process.exit(1)\n'
    write(source, m.GENERATOR, generator)
    document['generatorSha256'] = m.rel.raw_hash(generator)
    raw = json.dumps(document).encode()
    target = write(source, m.MANIFEST, raw)
    digest = m.rel.raw_hash(raw)
    verified, frozen = m.load_release(source, digest)
    current, candidates = m.capture(source, verified, 71)
    assert all(current[name] is None for name in m.NEW)
    assert all(candidates[name] == b'// fixed\n' for name in m.PATCHED)
    assert candidates[m.NEW[0]].endswith(b'\r\n')
    m.preflight(source, verified, frozen, candidates)
    rejected(lambda: m.preflight(source, verified, frozen, {**candidates, 'js/workbench.js': b'const = ;'}))
    write(source, m.GENERATOR, b'process.exit(0)')
    rejected(lambda: m.preflight(source, verified, frozen, candidates))
    write(source, m.NEW[0], b'/* raw style */\n')
    rejected(lambda: m.capture(source, verified, 71))
    target.write_bytes(raw + b' ')
    rejected(lambda: m.load_release(source, digest))
    foreign = json.dumps({**document, 'new': {**document['new'], 'server/config.json': '0' * 64}}).encode()
    target.write_bytes(foreign)
    rejected(lambda: m.load_release(source, m.rel.raw_hash(foreign)))
print(json.dumps(True))
`), true);
});

const publish = String.raw`
with tempfile.TemporaryDirectory(prefix='workbench-publish-test-') as directory:
    root = pathlib.Path(directory)
    m.APP = root / 'app'
    receipt = 'RESUME_SKILLS_OK' if 'js/resume-skills.js' in m.NEW else 'WORKBENCH_RELEASE_OK'
    m.rel.HOLD = root / 'hold'
    backup = root / 'recovery'
    backup.mkdir()
    current = {name: None if name in m.NEW else ('before ' + name).encode() for name in m.FILES}
    candidates = {name: ('candidate ' + name).encode() for name in m.FILES}
    for name, content in current.items():
        if content is not None:
            write(m.APP, name, content)
    (m.APP / 'css').mkdir()
    config = write(m.APP, 'server/config.json', b'synthetic config')
    events = []

    def forbidden(*args, **kwargs):
        raise AssertionError('non-static service operation attempted')

    def protection(target, gid, directory=False):
        assert gid == 71
        if directory:
            assert target in (m.APP / 'css', m.APP / 'js') and target.is_dir()
        else:
            assert target.relative_to(m.APP).as_posix() in m.FILES and target.is_file()

    def replace(target, content, gid, expected):
        assert gid == 71 and target.read_bytes() == expected
        name = target.relative_to(m.APP).as_posix()
        target.write_bytes(content)
        events.append(['replace', name, content == candidates[name]])

    def install(target, content, gid, on_created):
        assert gid == 71 and not target.exists()
        name = target.relative_to(m.APP).as_posix()
        target.write_bytes(content)
        on_created(('synthetic identity', name))
        events.append(['add', name])

    def remove(target, content, gid, identity):
        name = target.relative_to(m.APP).as_posix()
        assert gid == 71 and target.read_bytes() == content and identity == ('synthetic identity', name)
        target.unlink()
        events.append(['remove', name])

    def get(origin, route):
        assert origin == m.resume.ORIGIN
        name = m.static.urllib.parse.unquote(route[1:])
        if route.startswith('/api/'):
            return 401, b'{}'
        if name == m.HTML:
            return 404, b''
        if name == 'login.html' and name not in m.FILES:
            return 200, b'existing login'
        assert name in m.FILES
        if mode != 'success' and name == m.NEW[-1]:
            if mode == 'drift':
                (m.APP / 'index.html').write_bytes(b'foreign concurrent edit')
            return 200, b'wrong live script'
        return 200, (m.APP / name).read_bytes()

    m.rel.protected_source = protection
    m.helper.run = m.resume.helper.run = forbidden
    m.helper.get = get
    m.resume.health = lambda: None
    m.resume.process_state = lambda: '123'
    m.rel.timer_state = lambda: 'enabled-active'
    m.resume.atomic_install = replace
    m.base.install_new = install
    m.base.remove_new = remove
    m.resume.save_release(backup, {name: content for name, content in current.items() if content is not None}, {}, {})
    try:
        result = m.publish(current, candidates, 71, '123', 'enabled-active', backup)
        assert mode == 'success' and result['status'] == receipt and result['serviceRestarted'] is False
    except m.Refused:
        assert mode != 'success'

    assert config.read_bytes() == b'synthetic config'
    assert (backup / 'previous-public-code' / m.PATCHED[0]).read_bytes() == current[m.PATCHED[0]]
    for name in m.FILES:
        content = candidates[name] if mode == 'success' or (mode == 'drift' and name in m.NEW) else current[name]
        if mode == 'drift' and name == 'index.html':
            content = b'foreign concurrent edit'
        target = m.APP / name
        assert not target.exists() if content is None else target.read_bytes() == content
    assert (backup / receipt).exists() == (mode == 'success')
    assert (backup / 'APPLICATION_ROLLED_BACK').exists() == (mode == 'rollback')
    assert (backup / 'ROLLBACK_NEEDS_ATTENTION').exists() == (mode == 'drift')
    print(json.dumps(events))
`;

const html = '人力资源管理系统开发架构.html';
const installed = [['add', 'css/workbench.css'], ['add', 'js/workbench.js'], ['replace', 'js/auth.js', true],
  ['replace', 'js/app.js', true], ['replace', 'index.html', true], ['replace', html, true]];

test('workbench publication installs dependencies before the page without changing the running service', () => {
  assert.deepEqual(invoke(model + "\nmode = 'success'\n" + publish), installed);
});

test('workbench publication restores previous files on failed HTTP validation and preserves a foreign edit', () => {
  assert.deepEqual(invoke(model + "\nmode = 'rollback'\n" + publish), [...installed, ['replace', html, false],
    ['replace', 'index.html', false], ['replace', 'js/app.js', false], ['replace', 'js/auth.js', false],
    ['remove', 'js/workbench.js'], ['remove', 'css/workbench.css']]);
  assert.deepEqual(invoke(model + "\nmode = 'drift'\n" + publish), [...installed, ['replace', html, false],
    ['replace', 'js/app.js', false], ['replace', 'js/auth.js', false]]);
});

test('resume skills release verifies the new module and both entry pages, rolls back and protects concurrent changes', () => {
  const publisher = path.resolve(__dirname, '../deploy/apply-resume-skills.py');
  const files = ['js/employees.js','js/employee-profile.js','login.html','index.html',html];
  const install = [['add','js/resume-skills.js'], ...files.map(file => ['replace',file,true])];
  const restore = files.toReversed().map(file => ['replace',file,false]);
  const run = mode => invoke(model + "\nmode = '" + mode + "'\n" + publish, publisher);
  assert.deepEqual(run('success'), install);
  assert.deepEqual(run('rollback'), [...install,...restore,['remove','js/resume-skills.js']]);
  assert.deepEqual(run('drift'), [...install,...restore.filter(row => row[1] !== 'index.html')]);
});
