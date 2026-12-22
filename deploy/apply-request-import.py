#!/usr/bin/env python3
"""Publish reviewed overtime and leave import code on the relational service.

Default is preflight. --apply makes a verified private backup before briefly
gating writes and restarting the existing application. No import or SQL/schema
migration is performed by this publisher; only the fixed code inventory changes.
"""
import argparse
import contextlib
import datetime
import importlib.util
import json
import os
import pathlib
import signal
import stat
import sys
import tempfile
import urllib.parse

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('request_import_release_primitives', pathlib.Path(__file__).with_name('apply-mysql-relational.py'))
rel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rel)
base, helper, require, Refused = rel.base, rel.helper, rel.require, rel.Refused
APP, SERVICE, OWNER, HTML = rel.APP, rel.SERVICE, rel.OWNER, rel.HTML
PATCHED = ('server/auth-service.js', 'js/store.js', 'js/my-hours.js', 'js/overtime.js', 'js/leave.js', 'index.html')
NEW = ('server/request-import.js', 'js/request-import.js')
CODE, FILES = (*PATCHED, *NEW), (*PATCHED, *NEW, HTML)
SUPPORT = ('server/approval-workflow.js', 'server/approval-notifications.js', 'server/comp-time-import.js', 'js/comp-time-import.js')
PUBLIC = ('js/store.js', 'js/my-hours.js', 'js/overtime.js', 'js/leave.js', 'index.html', 'js/request-import.js')
MANIFEST = 'deploy/request-import-release.json'
TEST = 'tests/request-import.integration.test.js'
DOCS = ('README.md', '2026-12-22.md', 'updates/2026-12-22.md', '技术文档/系统开发架构.source.json', MANIFEST, 'deploy/apply-request-import.py')
APIS = tuple('/api/auth/request-import/' + kind + suffix for kind in ('overtime', 'leaveRequests') for suffix in ('/preview', ''))


def validate_release(document):
    require(isinstance(document, dict) and set(document) == {'schemaVersion', 'files'} and
            type(document['schemaVersion']) is int and document['schemaVersion'] == 1,
            'Unsupported application import release schema')
    rows = document['files']
    require(isinstance(rows, dict) and set(rows) == set(CODE), 'Exactly eight reviewed public code entries are required')
    for name, item in rows.items():
        fields = {'beforeSha256', 'afterSha256'} | ({'patches'} if name in PATCHED else set())
        require(isinstance(item, dict) and set(item) == fields, 'Invalid application import source entry')
        require(isinstance(item['afterSha256'], str) and rel.SHA.fullmatch(item['afterSha256']), 'Invalid candidate digest')
        require(item['beforeSha256'] is None if name in NEW else isinstance(item['beforeSha256'], str) and rel.SHA.fullmatch(item['beforeSha256']), 'Invalid existing source baseline or new-file declaration')
        if name in PATCHED:
            patches = item['patches']
            require(isinstance(patches, list) and len(patches) <= 100 and (patches or item['beforeSha256'] == item['afterSha256']), 'Reviewed production patches are missing')
            seen = set()
            for patch in patches:
                require(isinstance(patch, dict) and set(patch) == {'old', 'new'}, 'Invalid production patch')
                old, new = patch['old'], patch['new']
                require(isinstance(old, str) and isinstance(new, str) and old and new and old != new and old not in seen and
                        max(len(old), len(new)) <= 1024 * 1024 and '\r' not in old + new and '\0' not in old + new,
                        'Unsafe or duplicate production patch')
                seen.add(old)
    return document


def load_release(source, expected):
    path = rel.regular_file(source / MANIFEST)
    require(path.stat().st_size <= 4 * 1024 * 1024, 'Release manifest is too large')
    raw = path.read_bytes()
    require(rel.raw_hash(raw) == expected, 'Manifest differs from the fixed reviewed release')
    try:
        return validate_release(json.loads(raw.decode('utf-8'), object_pairs_hook=base.unique_object))
    except (UnicodeError, ValueError):
        raise Refused('Release manifest is not valid UTF-8 JSON')


def capture_current(gid):
    for directory in (APP, APP / 'server', APP / 'js'):
        rel.protected_source(directory, gid, directory=True)
    current = {}
    for name in (*PATCHED, HTML):
        rel.protected_source(APP / name, gid)
        current[name] = rel.regular_file(APP / name).read_bytes()
    for name in NEW:
        base.require_absent(APP / name)
        current[name] = None
    support = {}
    for name in SUPPORT:
        rel.protected_source(APP / name, gid)
        support[name] = rel.regular_file(APP / name).read_bytes()
    return current, support


def clean_environment():
    return {key: value for key, value in os.environ.items() if key.upper() in ('PATH', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT', 'WINDIR')}


def freeze_release(source, stage, current, document, support):
    validate_release(document)
    require(isinstance(support, dict) and set(support) == set(SUPPORT), 'Isolated production authentication dependencies are missing')
    candidates = {}
    for name, row in document['files'].items():
        if name in NEW:
            require(current[name] is None, 'New import source already exists')
            candidates[name] = rel.regular_file(source / name).read_bytes()
            require(rel.canonical_hash(candidates[name]) == row['afterSha256'], 'New import source differs from the reviewed candidate')
        else:
            require(current[name] is not None, 'Existing production source is missing')
            candidates[name] = base.patch_source(current[name], row)
    candidates[HTML] = rel.regular_file(source / HTML).read_bytes()
    for name in DOCS:
        rel.regular_file(source / name)
    env = clean_environment()
    for name, content in {**candidates, **support}.items():
        path = stage / name
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_bytes(content)
        os.chmod(path, 0o600)
        if name.endswith('.js'):
            helper.run(['node', '--check', path], env=env)
    env.update(TMPDIR=str(stage), TEMP=str(stage), TMP=str(stage),
               HR_REQUEST_IMPORT_AUTH_MODULE=str(stage / PATCHED[0]))
    helper.run(['node', '--test', rel.regular_file(source / TEST)], cwd=source, env=env)
    helper.run(['node', rel.regular_file(source / 'scripts/generate-architecture.cjs'), '--check'], cwd=source, env=env)
    return candidates


def public_check(port, candidates, readonly):
    rel.status(port, readonly)
    origin = 'http://127.0.0.1:' + str(port)
    for name in PUBLIC:
        code, body = helper.get(origin, '/' + name)
        require(code == 200 and body == candidates[name], 'Reviewed application import frontend is not served: ' + name)
    for route in APIS:
        require(base.api_status(port, 'POST', route) == (503 if readonly else 401), 'Anonymous application import boundary changed')
    require(base.api_status(port, 'GET', '/api/data/snapshot.json') == 401, 'Anonymous business data boundary changed')
    for name in (NEW[0], PATCHED[0], 'server/config.json', 'server/data/auth-users.json'):
        require(helper.get(origin, '/' + name)[0] == 404, 'Private server source or configuration is publicly served')
    require(helper.get(origin, '/' + urllib.parse.quote(HTML))[0] == 404, 'Architecture HTML must retain its offline access boundary')


def verify_support(support, gid):
    for name, content in support.items():
        rel.protected_source(APP / name, gid)
        require(rel.regular_file(APP / name).read_bytes() == content, 'Existing approval module changed during publication')


def verify_unchanged(data, database, frozen, backup, timer, tools, tool_digest, support, gid):
    require(rel.data_hashes(data) == frozen['files'], 'Runtime data or private configuration changed during publication')
    require(rel.stable_sql_digest(database, backup) == frozen['sql'], 'MySQL data changed during publication')
    require(rel.timer_state() == timer and rel.backup_state(tool_digest) == tools, 'Daily backup installation or schedule changed')
    verify_support(support, gid)


def restore_code(current, candidates, changed, created, gid):
    for name in reversed(changed):
        path = APP / name
        if current[name] is None:
            if name in created:
                base.remove_new(path, candidates[name], gid, created[name])
        else:
            rel.protected_source(path, gid)
            observed = rel.regular_file(path).read_bytes()
            require(observed in (current[name], candidates[name]), 'Unexpected source change retained for administrator review')
            if observed != current[name]:
                rel.atomic_install(path, current[name], gid)
            rel.protected_source(path, gid)


def publish(current, candidates, support, data, port, database, gid, timer, tools, tool_digest, backup, full_backup):
    changed, created, hold, stopped, committed = [], {}, None, False, False
    frozen = None
    def commit_gate():
        nonlocal committed
        committed = True
    try:
        require(rel.timer_state() == timer and rel.backup_state(tool_digest) == tools, 'Daily backup installation changed before publication')
        verify_support(support, gid)
        for name, original in current.items():
            if original is None:
                base.require_absent(APP / name)
            else:
                rel.protected_source(APP / name, gid)
                require(rel.regular_file(APP / name).read_bytes() == original, 'Production source changed during preflight')
        hold = rel.create_hold(gid)
        stopped = True
        helper.run(['systemctl', 'stop', SERVICE])
        require(helper.system_value('ActiveState') == 'inactive', 'Application did not stop for publication')
        frozen = {'files': rel.data_hashes(data), 'sql': rel.stable_sql_digest(database, backup)}
        for name in (*NEW, *PATCHED, HTML):
            if current[name] == candidates[name]:
                continue
            changed.append(name)
            if current[name] is None:
                base.install_new(APP / name, candidates[name], gid, on_created=lambda identity, name=name: created.__setitem__(name, identity))
            else:
                rel.atomic_install(APP / name, candidates[name], gid)
            rel.protected_source(APP / name, gid)
            helper.run(['runuser', '-u', OWNER, '--', 'test', '-r', APP / name])
        verify_unchanged(data, database, frozen, backup, timer, tools, tool_digest, support, gid)
        helper.run(['systemctl', 'start', SERVICE])
        public_check(port, candidates, True)
        require(helper.system_value('User') == OWNER, 'Application service identity changed')
        verify_unchanged(data, database, frozen, backup, timer, tools, tool_digest, support, gid)
        for name in FILES:
            rel.protected_source(APP / name, gid)
            require(rel.regular_file(APP / name).read_bytes() == candidates[name], 'Installed source changed during verification')
        (backup / 'integrity-proof.json').write_text(json.dumps(frozen) + '\n', encoding='utf-8')
        rel.clear_hold(hold, on_commit=commit_gate)
        public_check(port, candidates, False)
        result = {'status': 'REQUEST_IMPORT_RELEASE_OK', 'backup': str(backup), 'dataBackup': full_backup,
                  'installedFiles': list(FILES), 'newFiles': list(NEW), 'storageModel': 'relational',
                  'sourceProtected': True, 'dailyBackupTimerPreserved': True, 'automaticBackupEnabled': True,
                  'dailyTime': '02:00', 'timezone': 'Asia/Shanghai', 'serviceRestarted': True,
                  'businessDataWritten': False, 'privateConfigurationWritten': False, 'approvalModulesPreserved': True,
                  'sourceSha256': {name: rel.canonical_hash(candidates[name]) for name in CODE},
                  'frontendSha256': {name: rel.raw_hash(candidates[name]) for name in PUBLIC}}
        (backup / 'REQUEST_IMPORT_RELEASE_OK').write_text(json.dumps(result) + '\n', encoding='utf-8')
        return result
    except BaseException:
        if committed:
            (backup / 'COMMITTED_NEEDS_ATTENTION').write_text('Write gate was released. Preserve the new code and data; do not downgrade automatically.\n', encoding='utf-8')
            raise Refused('Application import code committed; final checks need review, old code was not restored')
        try:
            if stopped:
                helper.run(['systemctl', 'stop', SERVICE])
            if hold is not None:
                rel.hold_intact(hold)
            if frozen is not None:
                verify_unchanged(data, database, frozen, backup, timer, tools, tool_digest, support, gid)
            if changed:
                restore_code(current, candidates, changed, created, gid)
            if hold is not None:
                rel.clear_hold(hold)
            if stopped:
                helper.run(['systemctl', 'start', SERVICE])
                rel.status(port, False)
        except BaseException:
            (backup / 'ROLLBACK_NEEDS_ATTENTION').write_text('Maintenance gate and all recovery material retained; review source and data before recovery.\n', encoding='utf-8')
            raise Refused('Application import rollback needs administrator review; newer SQL data was not overwritten')
        raise


def save_release(source, backup, current, candidates, support):
    for prefix, values in (('previous-code', current), ('reviewed-release', candidates), ('production-support', support)):
        for name, content in values.items():
            if content is not None:
                target = backup / prefix / name
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                target.write_bytes(content)
                require(target.read_bytes() == content, 'Code backup verification failed')
    for name in DOCS:
        target = backup / 'reviewed-release' / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(rel.regular_file(source / name).read_bytes())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--expected-release-sha256', required=True, type=base.reviewed_hash)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--check', action='store_true', help='Check only; default')
    modes.add_argument('--apply', action='store_true', help='Back up, publish and restart the application')
    args = parser.parse_args(argv)
    source = helper.checked_path(args.source, 'dir')
    document = load_release(source, args.expected_release_sha256)
    require(os.name == 'posix' and os.geteuid() == 0, 'Run as root on the existing Linux server')
    require(source != APP and APP not in source.parents and source not in APP.parents, 'Reviewed release must be separate from the application')
    import grp
    gid = grp.getgrnam(OWNER).gr_gid
    with base.publication_lock() if args.apply else contextlib.nullcontext():
        with rel.MaintenanceLock(pathlib.Path('/run/hr-system-backup-install.lock')) if args.apply else contextlib.nullcontext():
            base.require_absent(rel.HOLD)
            data, port, database = helper.runtime()
            rel.status(port, False)
            timer, current_support = rel.timer_state(), capture_current(gid)
            current, support = current_support
            tool_digest = rel.raw_hash(rel.regular_file(rel.TOOL).read_bytes())
            tools = rel.backup_state(tool_digest)
            with tempfile.TemporaryDirectory(prefix='hr-request-import-preflight-') as temporary:
                candidates = freeze_release(source, pathlib.Path(temporary), current, document, support)
                if not args.apply:
                    result = {'status': 'REQUEST_IMPORT_RELEASE_CHECK', 'readyToApply': True, 'storageModel': 'relational', 'serviceRestarted': False, 'businessDataWritten': False}
                else:
                    full_backup = rel.full_daily_backup()
                    helper.checked_path(helper.BACKUPS)
                    helper.BACKUPS.mkdir(mode=0o700, exist_ok=True)
                    require(helper.BACKUPS.stat().st_uid == 0 and stat.S_IMODE(helper.BACKUPS.stat().st_mode) == 0o700, 'Publication backups must be root-private')
                    backup = pathlib.Path(tempfile.mkdtemp(prefix=datetime.datetime.now().strftime('%Y-%m-%d-request-import-%H%M%S-'), dir=helper.BACKUPS))
                    save_release(source, backup, current, candidates, support)
                    with rel.MaintenanceLock(pathlib.Path('/var/backups/hr-system/.daily-backup.lock')):
                        result = publish(current, candidates, support, data, port, database, gid, timer, tools, tool_digest, backup, full_backup)
                print(json.dumps(result), flush=True)


if __name__ == '__main__':
    os.umask(0o077)
    def interrupted(signum, frame):
        raise KeyboardInterrupt()
    for name in ('SIGTERM', 'SIGHUP'):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), interrupted)
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print('Application import publication stopped: ' + (str(error) if isinstance(error, Refused) else type(error).__name__), file=sys.stderr)
        sys.exit(1)
