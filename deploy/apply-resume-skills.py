#!/usr/bin/env python3
"""Publish the reviewed resume skills assets without restarting the HR service."""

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
from urllib.parse import quote

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('resume_skills_static_support', pathlib.Path(__file__).with_name('apply-brand-logo.py'))
static = importlib.util.module_from_spec(spec)
spec.loader.exec_module(static)
rel, resume, base, helper, require, Refused = static.rel, static.resume, static.base, static.helper, static.require, static.Refused
APP, OWNER, BACKUPS, HTML = static.APP, static.OWNER, static.BACKUPS, static.HTML
MANIFEST, GENERATOR = 'deploy/resume-skills-release.json', static.GENERATOR
PATCHED = ('js/employees.js', 'js/employee-profile.js', 'login.html', 'index.html')
NEW = ('js/resume-skills.js',)
FILES = (*NEW, *PATCHED, HTML)


def checked_digest(value):
    return isinstance(value, str) and static.SHA.fullmatch(value) is not None


def load_release(source, expected):
    path = rel.regular_file(source / MANIFEST)
    require(path.stat().st_size <= 1024 * 1024, 'Resume skills release manifest is too large')
    raw = path.read_bytes()
    require(rel.raw_hash(raw) == expected, 'Resume skills release manifest differs from the reviewed digest')
    document = json.loads(raw, object_pairs_hook=base.unique_object)
    require(isinstance(document, dict) and set(document) == {'schemaVersion', 'patched', 'new', 'htmlSha256', 'generatorSha256'}
            and type(document['schemaVersion']) is int and document['schemaVersion'] == 1
            and isinstance(document['patched'], dict) and set(document['patched']) == set(PATCHED)
            and isinstance(document['new'], dict) and set(document['new']) == set(NEW), 'Unexpected resume skills release inventory')
    require(all(checked_digest(value) for value in (*document['new'].values(), document['htmlSha256'], document['generatorSha256'])),
            'Invalid reviewed resume skills digest')
    for entry in document['patched'].values():
        require(isinstance(entry, dict) and set(entry) == {'beforeSha256', 'afterSha256', 'patches'}
                and all(checked_digest(entry[key]) for key in ('beforeSha256', 'afterSha256')) and entry['beforeSha256'] != entry['afterSha256']
                and isinstance(entry['patches'], list) and 1 <= len(entry['patches']) <= 20, 'Invalid reviewed production patch')
        for patch in entry['patches']:
            require(isinstance(patch, dict) and set(patch) == {'old', 'new'} and all(isinstance(value, str) and value and '\r' not in value and '\0' not in value for value in patch.values())
                    and patch['old'] != patch['new'], 'Invalid reviewed patch anchor')
    return document, raw


def capture(source, document, gid):
    for directory in (APP, APP / 'js'):
        rel.protected_source(directory, gid, directory=True)
    current, candidates = {}, {}
    for name in FILES:
        target = APP / name
        if name in NEW:
            base.require_absent(target)
            current[name] = None
        else:
            rel.protected_source(target, gid)
            current[name] = rel.regular_file(target).read_bytes()
        if name in PATCHED:
            candidates[name] = base.patch_source(current[name], document['patched'][name])
        else:
            candidates[name] = rel.regular_file(source / name).read_bytes()
            digest = document['htmlSha256'] if name == HTML else document['new'][name]
            require(rel.raw_hash(candidates[name]) == digest, 'Reviewed static source differs: ' + name)
    return current, candidates


def check_node(args, content, directory, message):
    result = subprocess.run(['node', *args], input=content, cwd=directory, env=resume.clean_environment(),
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
    require(result.returncode == 0, message)


def preflight(source, document, manifest, candidates):
    generator = rel.regular_file(source / GENERATOR).read_bytes()
    require(rel.raw_hash(generator) == document['generatorSha256'], 'Architecture generator differs from the reviewed digest')
    for name in (*NEW, 'js/employees.js', 'js/employee-profile.js'):
        check_node(['--check', '-'], candidates[name], source, 'Reviewed JavaScript syntax check failed: ' + name)
    for page in ('index.html', 'login.html'):
        require(candidates[page].count(b'js/employees.js?v=20261228-resume-skills"') == 1, 'Incorrect personnel script version')
    require(candidates['index.html'].count(b'js/resume-skills.js?v=20261228-resume-skills"') == 1
            and candidates['index.html'].count(b'js/employee-profile.js?v=20261228-resume-skills"') == 1,
            'Missing resume analysis scripts')
    check_node(['-', '--check'], generator, source / 'scripts', 'Architecture HTML differs from the reviewed source')
    for name, content in {MANIFEST: manifest, GENERATOR: generator, **{name: candidates[name] for name in (*NEW, 'js/employees.js', 'js/employee-profile.js', HTML)}}.items():
        require(rel.regular_file(source / name).read_bytes() == content, 'Reviewed source changed during preflight: ' + name)


def public_check(values):
    resume.health()
    for name in (*PATCHED, *NEW):
        code, body = helper.get(resume.ORIGIN, '/' + name)
        if values[name] is None:
            require(code == 404, 'New resume skills asset is already served: ' + name)
        else:
            require(code == 200 and body == values[name], 'Reviewed static file is not served exactly: ' + name)
    require(helper.get(resume.ORIGIN, '/' + quote(HTML))[0] == 404, 'Architecture HTML must retain its offline access boundary')
    for route in ('/api/data/snapshot.json', '/api/hr/features', '/api/hr/recruitment', '/api/hr/training'):
        require(helper.get(resume.ORIGIN, route)[0] == 401, 'Anonymous access boundary changed')


def state_matches(values, gid):
    for name, content in values.items():
        target = APP / name
        if content is None:
            base.require_absent(target)
        else:
            rel.protected_source(target, gid)
            require(rel.regular_file(target).read_bytes() == content, 'Static source changed during publication: ' + name)


def save_previous(current):
    directory = helper.checked_path(BACKUPS, 'dir')
    info = directory.stat()
    require(info.st_uid == 0 and info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o700, 'Publication backup directory must be root-private')
    backup = pathlib.Path(tempfile.mkdtemp(prefix=datetime.datetime.now().strftime('%Y-%m-%d-resume-skills-%H%M%S-'), dir=directory))
    prior = {name: content for name, content in current.items() if content is not None}
    resume.save_release(backup, prior, {}, {})
    for name, content in prior.items():
        path = backup / 'previous-public-code' / name
        require(rel.regular_file(path).read_bytes() == content, 'Previous static backup verification failed')
        base.sync_parent(path)
        if path.parent != backup / 'previous-public-code':
            base.sync_parent(path.parent)
    base.sync_parent(backup / 'previous-public-code')
    base.sync_parent(backup)
    return backup


def unchanged_service(pid, timer):
    base.require_absent(rel.HOLD)
    require(resume.process_state() == pid and rel.timer_state() == timer, 'Service or daily backup schedule changed during publication')


def restore(current, candidates, changed, installed, gid, backup):
    failures = []
    for name in reversed(changed):
        try:
            target = APP / name
            rel.protected_source(target, gid)
            observed = rel.regular_file(target).read_bytes()
            require(observed in (current[name], candidates[name]), 'Foreign source changes require manual review')
            if observed != current[name]:
                resume.atomic_install(target, current[name], gid, candidates[name])
        except BaseException:
            failures.append(name)
    if not failures:
        for name, identity in reversed(list(installed.items())):
            try:
                base.remove_new(APP / name, candidates[name], gid, identity)
            except BaseException:
                failures.append(name)
    if not failures:
        try:
            state_matches(current, gid)
        except BaseException:
            failures.append('static verification')
    if failures:
        resume.write_private(backup / 'ROLLBACK_NEEDS_ATTENTION', ('\n'.join(failures) + '\n').encode())
        raise Refused('Static rollback needs administrator review')
    resume.write_private(backup / 'APPLICATION_ROLLED_BACK', b'Previous static files restored.\n')


def publish(current, candidates, gid, pid, timer, backup):
    changed, installed = [], {}
    unchanged_service(pid, timer)
    state_matches(current, gid)
    try:
        for name in FILES:
            target = APP / name
            if name in NEW:
                rel.protected_source(target.parent, gid, directory=True)
                base.install_new(target, candidates[name], gid, on_created=lambda identity, name=name: installed.__setitem__(name, identity))
            else:
                changed.append(name)
                resume.atomic_install(target, candidates[name], gid, current[name])
        public_check(candidates)
        unchanged_service(pid, timer)
        state_matches(candidates, gid)
        result = {'status': 'RESUME_SKILLS_OK', 'installedFiles': list(FILES), 'serviceRestarted': False, 'sourceProtected': True,
                  'staticBackupVerified': True, 'dailyBackupTimerPreserved': True,
                  'sha256': {name: rel.raw_hash(candidates[name]) for name in FILES}}
        resume.write_private(backup / 'RESUME_SKILLS_OK', (json.dumps(result) + '\n').encode())
    except BaseException:
        if changed or installed:
            try:
                restore(current, candidates, changed, installed, gid, backup)
            finally:
                (backup / 'RESUME_SKILLS_OK').unlink(missing_ok=True)
        raise
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--expected-release-sha256', required=True, type=base.reviewed_hash)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--check', action='store_true', help='Read-only preflight; default')
    modes.add_argument('--apply', action='store_true', help='Publish the fixed resume skills assets')
    options = parser.parse_args()
    require(os.name == 'posix' and os.geteuid() == 0, 'Run on the existing Linux server as root')
    source = helper.checked_path(options.source, 'dir')
    require(source != APP and APP not in source.parents and source not in APP.parents, 'Use a separate reviewed release directory')
    import grp
    gid = grp.getgrnam(OWNER).gr_gid
    document, manifest = load_release(source, options.expected_release_sha256)
    with base.publication_lock() if options.apply else contextlib.nullcontext():
        with resume.publication_lock() if options.apply else contextlib.nullcontext():
            base.require_absent(rel.HOLD)
            pid, timer = resume.process_state(), rel.timer_state()
            current, candidates = capture(source, document, gid)
            public_check(current)
            preflight(source, document, manifest, candidates)
            unchanged_service(pid, timer)
            if options.apply:
                result = publish(current, candidates, gid, pid, timer, save_previous(current))
            else:
                result = {'status': 'RESUME_SKILLS_CHECK', 'readyToApply': True, 'serviceRestarted': False}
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
        message = str(error) if isinstance(error, (Refused, resume.Refused, helper.Refused)) else type(error).__name__
        print('Resume skills publication stopped: ' + message, file=sys.stderr)
        sys.exit(1)
