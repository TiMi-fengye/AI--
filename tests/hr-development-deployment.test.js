'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const python = process.platform === 'win32' ? 'python' : 'python3';
const publisher = path.resolve(__dirname, '../deploy/apply-hr-development.py');
const bridge = `import importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('hr_development_release', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
exec(sys.stdin.buffer.read().decode('utf-8'))
`;

const fixture = String.raw`
import pathlib
import tempfile

with tempfile.TemporaryDirectory(prefix='hr-development-deployment-test-') as directory:
    root = pathlib.Path(directory)
    m.APP = root / 'app'
    m.APP.mkdir()
    source = root / 'source'
    source.mkdir()
    saved = root / 'release'
    saved.mkdir()
    backup = root / 'backups'
    backup.mkdir()
    m.BACKUP_LOCK = root / 'maintenance.lock'
    m.rel.TOOL = root / 'daily-backup.py'
    m.rel.TOOL_MANIFEST = root / 'installation.json'
    gate = root / 'hold'
    schema = root / 'synthetic-schema.marker'
    events = []
    state = {'locked': False, 'active': True}
    tool_before = b'legacy backup tool'
    tool_after = b'backup tool supports both inventories'
    manifest_before = json.dumps({'files': {str(m.rel.TOOL): m.rel.raw_hash(tool_before)}}).encode()
    tools = {m.rel.TOOL: tool_before, m.rel.TOOL_MANIFEST: manifest_before}
    for target, content in tools.items():
        target.write_bytes(content)

    def write(parent, name, content):
        target = parent / name
        assert target.resolve().is_relative_to(root.resolve())
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        return target

    current = {name: None if name in m.NEW else ('before ' + name).encode() for name in m.FILES}
    candidates = {name: ('candidate ' + name).encode() for name in m.FILES}
    for name, content in current.items():
        if content is not None:
            write(m.APP, name, content)
    for name in m.DOCS:
        write(source, name, ('test public documentation ' + name).encode())
    private_config = write(m.APP, 'server/config.json', b'synthetic private config')
    private_data = write(m.APP, 'server/data/attendance.json', b'synthetic private records')

    class MaintenanceLock:
        def __init__(self, lock):
            assert lock == m.BACKUP_LOCK
        def __enter__(self):
            assert not state['locked']
            state['locked'] = True
            events.append('lock')
            return self
        def release(self):
            if state['locked']:
                state['locked'] = False
                events.append('unlock')
        def __exit__(self, *error):
            self.release()

    def require_source(target, gid):
        assert gid == 71 and target.is_file()
        assert target.relative_to(m.APP).as_posix() in m.FILES

    def install_app(target, content, gid):
        assert gid == 71 and state['locked'] and not state['active']
        write(m.APP, target.relative_to(m.APP), content)

    def new_app(target, content, gid, on_created):
        assert not target.exists()
        install_app(target, content, gid)
        on_created((target.stat().st_dev, target.stat().st_ino))

    def remove_app(target, content, gid, identity):
        assert state['locked'] and not state['active']
        require_source(target, gid)
        assert (target.stat().st_dev, target.stat().st_ino) == identity and target.read_bytes() == content
        target.unlink()

    def create_hold(gid):
        assert state['locked'] and state['active'] and gid == 71 and not gate.exists()
        gate.write_bytes(b'synthetic gate')
        events.append('hold')
        return gate

    def verify_hold(identity):
        assert identity == gate and gate.read_bytes() == b'synthetic gate'

    def clear_hold(identity, on_commit=None):
        verify_hold(identity)
        gate.unlink()
        if on_commit:
            on_commit()
        events.append('release-hold')

    def run(args, **options):
        assert state['locked'] and args in (['systemctl', 'stop', m.SERVICE], ['systemctl', 'start', m.SERVICE]), args
        action = args[1]
        state['active'] = action == 'start'
        events.append(action)

    def replace_tool(target, content):
        assert state['locked'] and not state['active'] and target in tools
        target.write_bytes(content)
        events.append('replace-tool-' + ('core' if target == m.rel.TOOL else 'manifest'))

    def current_tool():
        installed = m.rel.TOOL.read_bytes()
        digest = json.loads(m.rel.TOOL_MANIFEST.read_bytes())['files'][str(m.rel.TOOL)]
        assert digest == m.rel.raw_hash(installed)
        return installed

    def backup_state(digest):
        assert state['locked'] and not state['active'] and gate.exists() and not schema.exists()
        assert current_tool() == tool_after and m.rel.raw_hash(tool_after) == digest
        events.append('verify-upgraded-tool')
        if mode == 'backup-upgrade-failure':
            raise m.Refused('synthetic backup verification failure')

    def full_backup():
        assert not state['locked'] and state['active']
        title = 'after' if schema.exists() else 'before'
        retained = backup / title
        retained.mkdir()
        if title == 'after':
            assert gate.exists() and current_tool() == tool_after
        else:
            assert not gate.exists() and current_tool() == tool_before
        (retained / 'verified').write_text(title)
        events.append('backup-' + title)
        return str(retained)

    def verify_schema(actual, operation):
        assert actual == {} and gate.exists() and current_tool() == tool_after
        events.append(operation)
        if operation == '--apply':
            assert state['locked'] and not state['active']
            assert all((m.APP / name).read_bytes() == content for name, content in candidates.items())
            schema.write_bytes(b'additive tables retained')
            if mode == 'partial-ddl':
                raise m.Refused('synthetic partial DDL failure')
        else:
            assert operation == '--verify' and not state['locked'] and state['active']
            assert (backup / 'after' / 'verified').read_text() == 'after'
            if mode == 'post-backup-verification-failure':
                raise m.Refused('synthetic post-backup verification failure')

    def public_check(port, reviewed, readonly):
        assert port == 18080 and reviewed == candidates and state['active']
        assert gate.exists() == readonly
        events.append('http-readonly' if readonly else 'http-writable')
        if mode == 'late-health-failure' and not readonly:
            private_data.write_bytes(b'new ordinary business records')
            raise m.Refused('synthetic final HTTP check failure')

    def restored_status(port, readonly):
        assert port == 18080 and state['active'] and not readonly and not gate.exists()
        events.append('restored-status')

    m.helper.run = run
    m.helper.system_value = lambda key: 'active' if state['active'] else 'inactive'
    m.rel.protected_source = require_source
    m.rel.atomic_install = install_app
    m.base.install_new = new_app
    m.base.remove_new = remove_app
    m.rel.MaintenanceLock = MaintenanceLock
    m.rel.create_hold = create_hold
    m.rel.hold_intact = verify_hold
    m.rel.clear_hold = clear_hold
    m.rel.replace_tool_file = replace_tool
    m.rel.backup_state = backup_state
    m.rel.full_daily_backup = full_backup
    m.rel.timer_state = lambda: 'same schedule and enabled state'
    m.rel.status = restored_status
    m.check_schema = verify_schema
    m.public_check = public_check

    before_backup = full_backup()
    m.save_release(source, saved, current, candidates, tools)
    try:
        result = m.publish(current, candidates, tool_after, tools, {}, 71, 18080, m.rel.timer_state(), saved, before_backup)
    except m.Refused as error:
        assert mode != 'success' and str(error).startswith('synthetic '), error
        result = None

    assert state['active'] and not state['locked'] and not gate.exists()
    assert private_config.read_bytes() == b'synthetic private config'
    assert private_data.read_bytes() == (b'new ordinary business records' if mode == 'late-health-failure' else b'synthetic private records')
    assert (backup / 'before' / 'verified').read_text() == 'before'
    assert (saved / 'previous' / 'daily-backup.py').read_bytes() == tool_before
    assert (saved / 'previous' / 'backup-installation.json').read_bytes() == manifest_before
    for name, content in current.items():
        target = m.APP / name
        assert (saved / 'reviewed' / name).read_bytes() == candidates[name]
        if content is not None:
            assert (saved / 'previous' / name).read_bytes() == content
        if mode == 'success':
            assert target.read_bytes() == candidates[name]
        elif content is None:
            assert not target.exists()
        else:
            assert target.read_bytes() == content

    upgraded = mode != 'backup-upgrade-failure'
    after = mode not in ('backup-upgrade-failure', 'partial-ddl')
    assert current_tool() == (tool_after if upgraded else tool_before)
    assert schema.exists() == upgraded
    assert (backup / 'after' / 'verified').exists() == after
    assert not (saved / 'ROLLBACK_NEEDS_ATTENTION').exists()
    assert (saved / 'APPLICATION_ROLLED_BACK').exists() == (mode != 'success')
    if mode == 'success':
        assert result == json.loads((saved / 'HR_DEVELOPMENT_OK').read_text(encoding='utf-8'))
        assert result['status'] == 'HR_DEVELOPMENT_OK' and result['modulesEnabled'] is False
        assert result['backup'] == before_backup and result['postMigrationBackup'] == str(backup / 'after')
    else:
        assert result is None and not (saved / 'HR_DEVELOPMENT_OK').exists()
    print(json.dumps(events))
`;

function publish(mode) {
  const result = spawnSync(python, ['-c', bridge, publisher], {
    input: `mode = ${JSON.stringify(mode)}\n${fixture}`, encoding: 'utf8', timeout: 20000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const beforeSchema = ['backup-before', 'lock', 'hold', 'stop', 'replace-tool-core', 'replace-tool-manifest', 'verify-upgraded-tool'];
const afterSchema = ['--apply', 'start', 'http-readonly', 'unlock', 'backup-after', '--verify'];
const rollback = ['lock', 'stop', 'release-hold', 'start', 'restored-status', 'unlock'];

test('recruitment and training publication verifies both backups before releasing the write gate', () => {
  assert.deepEqual(publish('success'), [...beforeSchema, ...afterSchema, 'release-hold', 'http-writable']);
});

test('a backup upgrade failure before DDL restores previous source and backup tooling', () => {
  assert.deepEqual(publish('backup-upgrade-failure'), [
    ...beforeSchema, 'unlock', 'lock', 'stop', 'replace-tool-core', 'replace-tool-manifest', 'release-hold', 'start', 'restored-status', 'unlock'
  ]);
});

test('a partial DDL failure restores previous application source and keeps the compatible backup tooling', () => {
  assert.deepEqual(publish('partial-ddl'), [...beforeSchema, '--apply', 'unlock', ...rollback]);
});

test('a failed post-backup verification retains both backups while restoring previous application source', () => {
  assert.deepEqual(publish('post-backup-verification-failure'), [...beforeSchema, ...afterSchema, ...rollback]);
});

test('a late health failure preserves business changes made after the write gate opens', () => {
  assert.deepEqual(publish('late-health-failure'), [
    ...beforeSchema, ...afterSchema, 'release-hold', 'http-writable', 'lock', 'stop', 'start', 'restored-status', 'unlock'
  ]);
});
