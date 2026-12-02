#!/usr/bin/env python3
"""Publish the reviewed logo and architecture document without restarting HR."""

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
import subprocess
import sys
import tempfile
import urllib.parse

sys.dont_write_bytecode = True


def load_helper(filename, name):
    spec = importlib.util.spec_from_file_location(name, pathlib.Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


rel = load_helper('apply-mysql-relational.py', 'brand_logo_release_support')
resume = load_helper('apply-resume-text.py', 'brand_logo_static_support')
base, helper, require, Refused = rel.base, rel.helper, rel.require, rel.Refused
APP, OWNER, HTML = rel.APP, rel.OWNER, rel.HTML
BACKUPS = resume.BACKUPS
PATCHED = ('login.html', 'index.html')
CSS = 'css/brand-logo.css'
FILES = (CSS, *PATCHED, HTML)
MANIFEST = 'deploy/brand-logo-release.json'
GENERATOR = 'scripts/generate-architecture.cjs'
SHA = re.compile(r'[a-f0-9]{64}')


def load_release(source, expected):
    path = rel.regular_file(source / MANIFEST)
    require(path.stat().st_size <= 1024 * 1024, 'Logo release manifest is too large')
    raw = path.read_bytes()
    require(rel.raw_hash(raw) == expected, 'Logo release manifest differs from the reviewed digest')
    document = json.loads(raw, object_pairs_hook=base.unique_object)
    require(isinstance(document, dict) and set(document) == {'schemaVersion', 'patched', 'cssSha256', 'htmlSha256', 'generatorSha256'}
            and type(document['schemaVersion']) is int and document['schemaVersion'] == 1
            and isinstance(document['patched'], dict) and set(document['patched']) == set(PATCHED), 'Unexpected logo release inventory')
    require(all(isinstance(document[key], str) and SHA.fullmatch(document[key]) for key in ('cssSha256', 'htmlSha256', 'generatorSha256')),
            'Invalid reviewed logo release digest')
    for entry in document['patched'].values():
        require(isinstance(entry, dict) and set(entry) == {'beforeSha256', 'afterSha256', 'patches'}
                and all(isinstance(entry[key], str) and SHA.fullmatch(entry[key]) for key in ('beforeSha256', 'afterSha256'))
                and entry['beforeSha256'] != entry['afterSha256'] and isinstance(entry['patches'], list) and 1 <= len(entry['patches']) <= 20,
                'Invalid reviewed production patch')
        for patch in entry['patches']:
            require(isinstance(patch, dict) and set(patch) == {'old', 'new'} and all(isinstance(value, str) and value and '\r' not in value and '\0' not in value for value in patch.values())
                    and patch['old'] != patch['new'], 'Invalid reviewed patch anchor')
    return document, raw


def capture(source, document, gid):
    for directory in (APP, APP / 'css'):
        rel.protected_source(directory, gid, directory=True)
    base.require_absent(APP / CSS)
    current = {CSS: None}
    candidates = {}
    for name in (*PATCHED, HTML):
        target = APP / name
        rel.protected_source(target, gid)
        current[name] = rel.regular_file(target).read_bytes()
        if name in PATCHED:
            candidates[name] = base.patch_source(current[name], document['patched'][name])
    for name, key in ((CSS, 'cssSha256'), (HTML, 'htmlSha256')):
        candidates[name] = rel.regular_file(source / name).read_bytes()
        require(rel.raw_hash(candidates[name]) == document[key], 'Reviewed public source digest differs: ' + name)
    return current, candidates


def preflight(source, document, manifest, candidates):
    generator = rel.regular_file(source / GENERATOR).read_bytes()
    require(rel.raw_hash(generator) == document['generatorSha256'], 'Architecture generator differs from the reviewed digest')
    subprocess_result = subprocess.run(['node', '-', '--check'], input=generator, cwd=source / 'scripts', env=resume.clean_environment(),
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
    require(subprocess_result.returncode == 0, 'Architecture HTML differs from the reviewed source')
    for name, content in ((MANIFEST, manifest), (GENERATOR, generator), (CSS, candidates[CSS]), (HTML, candidates[HTML])):
        require(rel.regular_file(source / name).read_bytes() == content, 'Reviewed source changed during preflight: ' + name)


def public_check(values):
    resume.health()
    for name in (*PATCHED, CSS):
        code, body = helper.get(resume.ORIGIN, '/' + name)
        if values[name] is None:
            require(code == 404, 'New logo stylesheet is already served')
        else:
            require(code == 200 and body == values[name], 'Reviewed static file is not served exactly: ' + name)
    require(helper.get(resume.ORIGIN, '/' + urllib.parse.quote(HTML))[0] == 404, 'Architecture HTML must retain the offline access boundary')
    for route in ('/api/data/snapshot.json', '/api/hr/features'):
        require(helper.get(resume.ORIGIN, route)[0] == 401, 'Anonymous access boundary changed')


def save_release(current, candidates, manifest):
    directory = helper.checked_path(BACKUPS, 'dir')
    info = directory.stat()
    require(info.st_uid == 0 and info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o700, 'Publication backup directory must be root-private')
    folder = pathlib.Path(tempfile.mkdtemp(prefix=datetime.datetime.now().strftime('%Y-%m-%d-brand-logo-%H%M%S-'), dir=directory))
    prior = {name: content for name, content in current.items() if content is not None}
    resume.save_release(folder, prior, candidates, {MANIFEST: manifest})
    for prefix, expected in (('previous-public-code', prior), ('reviewed-release', {**candidates, MANIFEST: manifest})):
        for name, content in expected.items():
            path = folder / prefix / name
            require(rel.regular_file(path).read_bytes() == content, 'Static publication backup verification failed')
            base.sync_parent(path)
            if path.parent != folder / prefix:
                base.sync_parent(path.parent)
        base.sync_parent(folder / prefix)
    base.sync_parent(folder)
    return folder


def state_matches(values, gid):
    for name in FILES:
        target = APP / name
        if values[name] is None:
            base.require_absent(target)
        else:
            rel.protected_source(target, gid)
            require(rel.regular_file(target).read_bytes() == values[name], 'Static source changed during publication: ' + name)


def publish(current, candidates, gid, pid, timer, backup):
    changed, created = [], []
    try:
        require(resume.process_state() == pid and rel.timer_state() == timer, 'Service or daily backup schedule changed before publication')
        base.require_absent(rel.HOLD)
        state_matches(current, gid)
        base.install_new(APP / CSS, candidates[CSS], gid, on_created=created.append)
        rel.protected_source(APP / CSS, gid)
        for name in (*PATCHED, HTML):
            changed.append(name)
            resume.atomic_install(APP / name, candidates[name], gid, current[name])
        public_check(candidates)
        require(resume.process_state() == pid and rel.timer_state() == timer, 'Service or daily backup schedule changed during publication')
        state_matches(candidates, gid)
        result = {'status': 'HR_BRAND_LOGO_OK', 'installedFiles': list(FILES), 'serviceRestarted': False, 'sourceProtected': True,
                  'staticBackupVerified': True, 'dailyBackupTimerPreserved': True,
                  'sha256': {name: rel.raw_hash(candidates[name]) for name in FILES}}
        resume.write_private(backup / 'HR_BRAND_LOGO_OK', (json.dumps(result) + '\n').encode())
        base.sync_parent(backup / 'HR_BRAND_LOGO_OK')
        return result
    except BaseException:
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
        if created:
            try:
                base.remove_new(APP / CSS, candidates[CSS], gid, created[0])
            except BaseException:
                failures.append(CSS)
        if failures:
            resume.write_private(backup / 'ROLLBACK_NEEDS_ATTENTION', ('\n'.join(failures) + '\n').encode())
            raise Refused('Static rollback needs administrator review')
        if changed or created:
            state_matches(current, gid)
            resume.write_private(backup / 'APPLICATION_ROLLED_BACK', b'Previous static files restored.\n')
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--expected-release-sha256', required=True, type=base.reviewed_hash)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--check', action='store_true', help='Read-only preflight; default')
    modes.add_argument('--apply', action='store_true', help='Publish only the fixed static files')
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
            require(resume.process_state() == pid and rel.timer_state() == timer, 'Service or daily backup schedule changed during preflight')
            if options.apply:
                backup = save_release(current, candidates, manifest)
                result = publish(current, candidates, gid, pid, timer, backup)
            else:
                result = {'status': 'HR_BRAND_LOGO_CHECK', 'readyToApply': True, 'serviceRestarted': False}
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
        print('Logo publication stopped: ' + message, file=sys.stderr)
        sys.exit(1)
