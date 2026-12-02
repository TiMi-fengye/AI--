#!/usr/bin/env python3
"""Enable the reviewed training release for every building with recruitment off."""

import argparse
import contextlib
import datetime
import importlib.util
import json
import os
import pathlib
import re
import signal
import stat
import sys
import tempfile
from typing import NamedTuple

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('training_release_support', pathlib.Path(__file__).with_name('apply-mysql-relational.py'))
rel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rel)
base, helper, require, Refused = rel.base, rel.helper, rel.require, rel.Refused

APP, SERVICE, OWNER = rel.APP, rel.SERVICE, rel.OWNER
CONFIG = APP / 'server/config.json'
BACKUPS = pathlib.Path('/root/hr-system-backups')
BACKUP_LOCK = pathlib.Path('/var/backups/hr-system/.daily-backup.lock')
MANIFEST = pathlib.Path(__file__).with_name('hr-development-release.json')
RELEASE_DIGEST = 'e66708c1c624a4c7fd2dbdd5794ee636f2b0c69244cb6ff81246b247d5b83cee'
ASSETS = ('server/hr-development.js', 'server/hr-development-schema.js', 'js/hr-development.js')
ROUTES = ('/api/hr/features', '/api/hr/recruitment', '/api/hr/training')


class Config(NamedTuple):
    raw: bytes
    uid: int
    gid: int
    mode: int
    identity: tuple


def state(raw, info):
    return Config(raw, info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode), (info.st_dev, info.st_ino))


def read_config(uid):
    helper.checked_path(CONFIG, 'file')
    fd = os.open(CONFIG, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid in (0, uid), 'Unexpected configuration ownership or type')
        limit = 4 * 1024 * 1024
        raw = stream.read(limit + 1)
        observed = os.fstat(stream.fileno())
        require(len(raw) <= limit and (info.st_mtime_ns, info.st_size) == (observed.st_mtime_ns, observed.st_size), 'Configuration changed during read')
        return state(raw, observed)


def decode(raw):
    def invalid_constant(_):
        raise Refused('Invalid configuration number')

    config = json.loads(raw.decode('utf-8'), object_pairs_hook=base.unique_object, parse_constant=invalid_constant)
    require(isinstance(config, dict) and isinstance(config.get('hrDevelopment', {}), dict), 'Unexpected configuration structure')
    return config


def activation(raw):
    config = decode(raw)
    development = config.setdefault('hrDevelopment', {})
    recruitment = development.get('recruitment')
    require(recruitment is None or recruitment is False or recruitment == 'false', 'Recruitment must already be disabled')
    if development.get('training') is True and development.get('recruitment') is False and 'pilotBuildings' not in development:
        return raw
    development.update(training=True, recruitment=False)
    development.pop('pilotBuildings', None)
    return (json.dumps(config, ensure_ascii=True, allow_nan=False, indent=2) + '\n').encode('utf-8')


def reviewed_manifest():
    raw = rel.regular_file(MANIFEST).read_bytes()
    require(rel.raw_hash(raw) == RELEASE_DIGEST, 'Reviewed release manifest differs')
    return json.loads(raw, object_pairs_hook=base.unique_object)


def verified_release(gid):
    manifest = reviewed_manifest()
    for folder in (APP, APP / 'server', APP / 'js'):
        rel.protected_source(folder, gid, directory=True)
    for name in ASSETS:
        target = APP / name
        rel.protected_source(target, gid)
        require(rel.raw_hash(target.read_bytes()) == manifest['new'][name], 'Installed training release differs')
    server = APP / 'server/server.js'
    rel.protected_source(server, gid)
    require(rel.canonical_hash(server.read_bytes()) == manifest['patched']['server/server.js']['afterSha256'], 'Installed server differs')


def runtime(recruitment_enabled=False):
    require(helper.system_value('User') == OWNER and helper.system_value('ActiveState') == 'active', 'Expected active hrsystem service')
    pid = helper.system_value('MainPID')
    require(re.fullmatch(r'[1-9][0-9]*', pid), 'Service process unavailable')
    environment = rel.service_environment()
    require(helper.system_value('MainPID') == pid, 'Service process changed')
    recruitment = 'true' if recruitment_enabled else 'false'
    require(environment.get('HR_TRAINING_ENABLED', 'true') == 'true' and environment.get('HR_RECRUITMENT_ENABLED', recruitment) == recruitment
            and 'HR_DEVELOPMENT_PILOT_BUILDINGS' not in environment, 'Conflicting service feature override')
    return pid, environment.get('HR_PORT')


def service_port(config, override):
    value = int(override or decode(config.raw).get('port') or 8080)
    require(0 < value < 65536, 'Invalid application port')
    return value


def health(port):
    rel.status(port, False)
    origin = 'http://127.0.0.1:' + str(port)
    require(all(helper.get(origin, route)[0] == 401 for route in ROUTES), 'Anonymous API authorization check failed')


def backup_config(original, label='training'):
    parent = helper.checked_path(BACKUPS, 'dir')
    info = parent.stat()
    require(info.st_uid == 0 and info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o700, 'Private backup directory is required')
    prefix = datetime.datetime.now().strftime('%Y-%m-%d-' + label + '-activation-%H%M%S-')
    folder = pathlib.Path(tempfile.mkdtemp(prefix=prefix, dir=parent))
    target = folder / 'config.json'
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(original.raw)
        stream.flush()
        os.fsync(stream.fileno())
    base.sync_parent(target)
    base.sync_parent(folder)
    require(target.read_bytes() == original.raw, 'Configuration backup verification failed')


def replace_config(uid, expected, raw, attempts):
    require(read_config(uid) == expected, 'Configuration changed before replacement')
    fd, filename = tempfile.mkstemp(prefix='.training-activation-', dir=CONFIG.parent)
    pending = pathlib.Path(filename)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(raw)
            stream.flush()
            os.fchown(stream.fileno(), expected.uid, expected.gid)
            os.fchmod(stream.fileno(), expected.mode)
            os.fsync(stream.fileno())
            proposed = state(raw, os.fstat(stream.fileno()))
        require(read_config(uid) == expected, 'Configuration changed during replacement')
        attempts.append(proposed)
        os.replace(pending, CONFIG)
        base.sync_parent(CONFIG)
        return proposed
    finally:
        pending.unlink(missing_ok=True)


def verify(uid, gid, expected, timer, port, runtime_check):
    health(port)
    pid, override = runtime_check()
    require(service_port(expected, override) == port and read_config(uid) == expected, 'Service configuration changed after restart')
    require(rel.timer_state() == timer, 'Daily backup schedule changed')
    base.require_absent(rel.HOLD)
    verified_release(gid)
    return pid


def apply(uid, gid, original, candidate, timer, pid, port, *, runtime_check=None, external_check=None, backup=None, receipt='HR_TRAINING'):
    attempts = []
    runtime_check = runtime_check or runtime
    backup = backup or backup_config
    with rel.MaintenanceLock(BACKUP_LOCK):
        base.require_absent(rel.HOLD)
        current_pid, override = runtime_check()
        require(current_pid == pid and service_port(original, override) == port and rel.timer_state() == timer
                and read_config(uid) == original, 'Live configuration changed during review')
        verified_release(gid)
        if external_check:
            external_check()
        backup(original)
        try:
            helper.run(['systemctl', 'stop', SERVICE])
            require(helper.system_value('ActiveState') == 'inactive', 'Service did not stop')
            installed = replace_config(uid, original, candidate, attempts)
            helper.run(['systemctl', 'start', SERVICE])
            require(verify(uid, gid, installed, timer, port, runtime_check) != pid, 'Service process did not restart')
            if external_check:
                external_check()
        except (Exception, KeyboardInterrupt):
            try:
                observed = read_config(uid)
                restored = original
                if observed != original:
                    require(attempts and observed == attempts[-1], 'Configuration changed during activation')
                    helper.run(['systemctl', 'stop', SERVICE])
                    require(helper.system_value('ActiveState') == 'inactive', 'Service did not stop for rollback')
                    restored = replace_config(uid, observed, original.raw, [])
                helper.run(['systemctl', 'start', SERVICE])
                verify(uid, gid, restored, timer, port, runtime_check)
            except (Exception, KeyboardInterrupt) as recovery:
                raise Refused(receipt + '_ROLLBACK_NEEDS_ATTENTION') from recovery
            raise Refused(receipt + '_ROLLED_BACK')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true', help='Check the live installation without changing it (default)')
    mode.add_argument('--apply', action='store_true', help='Back up the configuration, enable training and restart the existing service')
    options = parser.parse_args()
    require(os.name == 'posix' and os.geteuid() == 0, 'Run on the existing Linux server as root')
    import grp
    import pwd
    uid, gid = pwd.getpwnam(OWNER).pw_uid, grp.getgrnam(OWNER).gr_gid
    with base.publication_lock() if options.apply else contextlib.nullcontext():
        base.require_absent(rel.HOLD)
        verified_release(gid)
        original = read_config(uid)
        candidate = activation(original.raw)
        pid, override = runtime()
        port = service_port(original, override)
        timer = rel.timer_state()
        health(port)
        changed = candidate != original.raw
        if options.apply:
            apply(uid, gid, original, candidate, timer, pid, port)
            result = {'status': 'HR_TRAINING_ENABLED_OK', 'trainingEnabled': True, 'recruitmentEnabled': False,
                      'allBuildings': True, 'serviceRestarted': True, 'configurationBackupVerified': True,
                      'dailyBackupTimerPreserved': True}
        else:
            result = {'status': 'HR_TRAINING_CHECK', 'configurationChangeNeeded': changed}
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
        message = str(error) if isinstance(error, Refused) else type(error).__name__
        print('Training activation stopped: ' + message, file=sys.stderr)
        sys.exit(1)
