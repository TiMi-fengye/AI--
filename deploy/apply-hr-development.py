#!/usr/bin/env python3
"""Install the reviewed recruitment/training release with both menus disabled."""

import argparse
import contextlib
import datetime
import importlib.util
import json
import os
import pathlib
import signal
import stat
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('relational_release', pathlib.Path(__file__).with_name('apply-mysql-relational.py'))
rel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rel)
base, helper, require, Refused = rel.base, rel.helper, rel.require, rel.Refused
APP, SERVICE, OWNER = rel.APP, rel.SERVICE, rel.OWNER
MANIFEST = 'deploy/hr-development-release.json'
PATCHED = ('server/server.js', 'js/app.js', 'js/auth.js', 'js/store.js', 'index.html')
NEW = ('server/hr-development.js', 'server/hr-development-schema.js', 'server/hr-recruitment.js',
       'server/hr-training.js', 'js/hr-development.js')
FILES = (*PATCHED, *NEW, rel.HTML)
DOCS = ('README.md', '2026-12-01.md', 'updates/2026-12-01.md', '技术文档/15-招聘与培训管理.md',
        '技术文档/README.md', '技术文档/系统开发架构.source.json', 'deploy/apply-hr-development.py', MANIFEST)
BACKUP_BASELINE = '34cae4644d5d1236db7477d201e065eedd35f964a4668f179998bc0d746faac6'
BACKUP_LOCK = pathlib.Path('/var/backups/hr-system/.daily-backup.lock')


def load_release(source, expected):
    raw = rel.regular_file(source / MANIFEST).read_bytes()
    require(len(raw) <= 1024 * 1024 and rel.raw_hash(raw) == expected, 'Unreviewed recruitment and training release')
    document = json.loads(raw, object_pairs_hook=base.unique_object)
    require(set(document) == {'schemaVersion', 'patched', 'new', 'htmlSha256', 'backupSha256', 'generatorSha256'} and document['schemaVersion'] == 1 and
            set(document['patched']) == set(PATCHED) and set(document['new']) == set(NEW), 'Unexpected release inventory')
    for name in PATCHED:
        entry = document['patched'][name]
        require(set(entry) == {'beforeSha256', 'afterSha256', 'patches'} and len(entry['patches']) in range(1, 21), 'Invalid reviewed production patch')
        for patch in entry['patches']:
            require(set(patch) == {'old', 'new'} and all(isinstance(value, str) and value and '\r' not in value and '\0' not in value for value in patch.values()),
                    'Invalid reviewed patch anchors')
    return document


def capture(source, document, gid):
    for folder in (APP, APP / 'server', APP / 'js'):
        rel.protected_source(folder, gid, directory=True)
    current, candidates = {}, {}
    for name in FILES:
        target = APP / name
        if name in NEW:
            base.require_absent(target)
            current[name] = None
            candidates[name] = rel.regular_file(source / name).read_bytes()
            require(rel.raw_hash(candidates[name]) == document['new'][name], 'Unreviewed new source: ' + name)
        else:
            rel.protected_source(target, gid)
            current[name] = rel.regular_file(target).read_bytes()
            if name in PATCHED:
                candidates[name] = base.patch_source(current[name], document['patched'][name])
            else:
                candidates[name] = rel.regular_file(source / name).read_bytes()
                require(rel.raw_hash(candidates[name]) == document['htmlSha256'], 'Unreviewed architecture document')
    backup = rel.regular_file(source / 'deploy/daily-backup.py').read_bytes()
    require(rel.raw_hash(backup) == document['backupSha256'] and document['backupSha256'] != BACKUP_BASELINE, 'Unreviewed backup upgrade')
    return current, candidates, backup


def env_without_shell_overrides(actual):
    result = {key: value for key, value in os.environ.items() if key.upper() in ('PATH', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT', 'WINDIR')}
    result.update({key: value for key, value in actual.items() if key.startswith('HR_MYSQL_')})
    return result


def assert_disabled(actual):
    config = json.loads(rel.regular_file(APP / 'server/config.json').read_bytes())
    settings = config.get('hrDevelopment') or {}
    for key, env_name in (('recruitment', 'HR_RECRUITMENT_ENABLED'), ('training', 'HR_TRAINING_ENABLED')):
        require(actual.get(env_name, settings.get(key, False)) in (False, 'false'), 'Install with both modules disabled; use pilot settings after acceptance')


def check_schema(actual, mode):
    output = helper.run(['node', APP / 'server/hr-development-schema.js', mode], cwd=APP,
                        env=env_without_shell_overrides(actual), timeout=180)
    result = json.loads(output)
    require(result.get('status') == 'HR_DEVELOPMENT_SCHEMA_READY' and result.get('schemaVersion') == 1 and len(result['tables']) == 10,
            'Recruitment and training schema verification failed')


def public_check(port, candidates, readonly):
    rel.status(port, readonly)
    origin = 'http://127.0.0.1:' + str(port)
    for name in ('index.html', 'js/app.js', 'js/auth.js', 'js/store.js', 'js/hr-development.js'):
        status, body = helper.get(origin, '/' + name)
        require(status == 200 and body == candidates[name], 'Public source verification failed: ' + name)
    require(helper.get(origin, '/api/hr/features')[0] == 401 and helper.get(origin, '/api/hr/recruitment')[0] == 401 and
            helper.get(origin, '/api/hr/training')[0] == 401 and helper.get(origin, '/server/hr-development.js')[0] == 404,
            'Anonymous module access boundary verification failed')


def save_release(source, folder, current, candidates, tools):
    backup_dir = folder / 'previous'
    backup_dir.mkdir(mode=0o700)
    staged = folder / 'reviewed'
    staged.mkdir(mode=0o700)
    for name, content in current.items():
        if content is None:
            continue
        target = backup_dir / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(content)
    for name, content in {**candidates, **{name: rel.regular_file(source / name).read_bytes() for name in DOCS}}.items():
        target = staged / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(content)
    (backup_dir / 'daily-backup.py').write_bytes(tools[rel.TOOL])
    (backup_dir / 'backup-installation.json').write_bytes(tools[rel.TOOL_MANIFEST])


def preflight(source, candidates, generator_sha):
    with tempfile.TemporaryDirectory(prefix='hr-development-check-') as directory:
        for name, content in candidates.items():
            if name.endswith('.js'):
                target = pathlib.Path(directory) / pathlib.Path(name).name
                target.write_bytes(content)
                helper.run(['node', '--check', target], env=env_without_shell_overrides({}))
    generator = rel.regular_file(source / 'scripts/generate-architecture.cjs').read_bytes()
    require(rel.raw_hash(generator) == generator_sha, 'Unreviewed architecture generator')
    result = subprocess.run(['node', '-', '--check'], input=generator, cwd=source / 'scripts',
                            env=env_without_shell_overrides({}), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
    require(result.returncode == 0, 'Reviewed architecture does not match the release')


def publish(current, candidates, backup_core, tools, actual, gid, port, timer, folder, data_backup):
    installed, changed = {}, []
    stopped = False
    hold = None
    backup_ready = False
    tool_changes = []

    def gate_released():
        nonlocal hold
        hold = None

    try:
        with rel.MaintenanceLock(BACKUP_LOCK) as maintenance:
            require(rel.timer_state() == timer, 'Backup schedule changed during preflight')
            hold = rel.create_hold(gid)
            stopped = True
            helper.run(['systemctl', 'stop', SERVICE])
            require(helper.system_value('ActiveState') == 'inactive', 'Application did not stop')
            for name in FILES:
                target = APP / name
                if current[name] is None:
                    base.install_new(target, candidates[name], gid, on_created=lambda value, key=name: installed.__setitem__(key, value))
                else:
                    rel.protected_source(target, gid)
                    require(target.read_bytes() == current[name], 'Production file changed: ' + name)
                    changed.append(name)
                    rel.atomic_install(target, candidates[name], gid)
                rel.protected_source(target, gid)
            if tools[rel.TOOL] != backup_core:
                require(all(path.read_bytes() == raw for path, raw in tools.items()), 'Managed backup installation changed during preflight')
                revised = rel.revised_backup_state(tools, backup_core)
                for target in (rel.TOOL, rel.TOOL_MANIFEST):
                    tool_changes.append((target, revised[target]))
                    rel.replace_tool_file(target, revised[target])
            rel.backup_state(rel.raw_hash(backup_core))
            backup_ready = True
            check_schema(actual, '--apply')
            helper.run(['systemctl', 'start', SERVICE])
            public_check(port, candidates, True)
            require(rel.timer_state() == timer, 'Backup schedule changed during installation')
            maintenance.release()
        post_backup = rel.full_daily_backup()
        check_schema(actual, '--verify')
        require(rel.timer_state() == timer, 'Backup schedule changed after installation')
        rel.clear_hold(hold, on_commit=gate_released)
        public_check(port, candidates, False)
        result = {'status': 'HR_DEVELOPMENT_OK', 'modulesEnabled': False, 'backup': data_backup,
                  'postMigrationBackup': post_backup, 'rollbackSource': str(folder), 'sourceProtected': True,
                  'dailyBackupTimerPreserved': True, 'serviceRestarted': True}
        (folder / 'HR_DEVELOPMENT_OK').write_text(json.dumps(result) + '\n', encoding='utf-8')
        return result
    except BaseException:
        try:
            if stopped:
                with rel.MaintenanceLock(BACKUP_LOCK):
                    helper.run(['systemctl', 'stop', SERVICE])
                    for name in reversed(changed):
                        target = APP / name
                        require(target.read_bytes() in (current[name], candidates[name]), 'Unexpected concurrent source change')
                        if target.read_bytes() != current[name]:
                            rel.atomic_install(target, current[name], gid)
                    for name, identity in reversed(list(installed.items())):
                        base.remove_new(APP / name, candidates[name], gid, identity)
                    if not backup_ready:
                        for target, candidate in tool_changes:
                            observed = target.read_bytes()
                            require(observed in (tools[target], candidate), 'Unexpected concurrent backup tool change')
                            if observed != tools[target]:
                                rel.replace_tool_file(target, tools[target])
                    if hold is not None:
                        rel.clear_hold(hold)
                    helper.run(['systemctl', 'start', SERVICE])
                    rel.status(port, False)
                (folder / 'APPLICATION_ROLLED_BACK').write_text('Application restored. Additive schema and compatible backup tool may remain.\n')
            elif hold is not None:
                rel.clear_hold(hold)
        except BaseException:
            (folder / 'ROLLBACK_NEEDS_ATTENTION').write_text('Inspect this private publication backup before retrying.\n')
            raise Refused('Recovery needs administrator review; existing database records were retained')
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--expected-release-sha256', required=True, type=base.reviewed_hash)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    require(os.name == 'posix' and os.geteuid() == 0, 'Run on the existing Linux server as root')
    source = helper.checked_path(args.source, 'dir')
    require(source != APP and APP not in source.parents and source not in APP.parents, 'Use a separate reviewed release directory')
    import grp
    gid = grp.getgrnam(OWNER).gr_gid
    document = load_release(source, args.expected_release_sha256)
    with base.publication_lock() if args.apply else contextlib.nullcontext():
        with rel.MaintenanceLock(pathlib.Path('/run/hr-system-backup-install.lock')) if args.apply else contextlib.nullcontext():
            base.require_absent(rel.HOLD)
            _, port, _ = helper.runtime()
            actual, timer = rel.service_environment(), rel.timer_state()
            assert_disabled(actual)
            rel.status(port, False)
            current, candidates, backup_core = capture(source, document, gid)
            backup_digest = rel.raw_hash(backup_core)
            observed = rel.raw_hash(rel.regular_file(rel.TOOL).read_bytes())
            require(observed in (BACKUP_BASELINE, backup_digest), 'Unexpected backup tool version')
            tools = rel.backup_state(observed)
            preflight(source, candidates, document['generatorSha256'])
            if not args.apply:
                print(json.dumps({'status': 'HR_DEVELOPMENT_CHECK', 'modulesEnabled': False}), flush=True)
                return
            data_backup = rel.full_daily_backup()
            parent = helper.checked_path(helper.BACKUPS, 'dir')
            require(parent.stat().st_uid == 0 and stat.S_IMODE(parent.stat().st_mode) == 0o700, 'Private release backup directory is required')
            folder = pathlib.Path(tempfile.mkdtemp(prefix=datetime.datetime.now().strftime('%Y-%m-%d-hr-development-%H%M%S-'), dir=parent))
            save_release(source, folder, current, candidates, tools)
            print(json.dumps(publish(current, candidates, backup_core, tools, actual, gid, port, timer, folder, data_backup)), flush=True)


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
        print('Recruitment/training publication stopped: ' + (str(error) if isinstance(error, Refused) else type(error).__name__), file=sys.stderr)
        sys.exit(1)
