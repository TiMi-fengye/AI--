#!/usr/bin/env python3
"""Publish reviewed platform and navigation labels without restarting the service."""

import argparse
import contextlib
import importlib.util
import json
import os
import pathlib
import signal
import sys
from urllib.parse import quote

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('platform_name_static_support', pathlib.Path(__file__).with_name('apply-workbench.py'))
workbench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(workbench)
rel, resume, base, helper, require, Refused = workbench.rel, workbench.resume, workbench.base, workbench.helper, workbench.require, workbench.Refused
APP, OWNER, HTML, GENERATOR = workbench.APP, workbench.OWNER, workbench.HTML, workbench.GENERATOR
MANIFEST = 'deploy/platform-name-release.json'
PUBLIC = ('js/app.js', 'js/admin.js', 'js/ai.js', 'js/feishu.js', 'manifest.json', 'status.html', 'login.html', 'index.html', 'sw.js')
FILES = (*PUBLIC, HTML)


def load_release(source, expected):
    path = rel.regular_file(source / MANIFEST)
    require(path.stat().st_size <= 128 * 1024, 'Platform name release manifest is too large')
    raw = path.read_bytes()
    require(rel.raw_hash(raw) == expected, 'Platform name release differs from the reviewed digest')
    document = json.loads(raw, object_pairs_hook=base.unique_object)
    require(isinstance(document, dict) and set(document) == {'schemaVersion', 'patched', 'htmlSha256', 'generatorSha256'}
            and type(document['schemaVersion']) is int and document['schemaVersion'] == 1
            and isinstance(document['patched'], dict) and set(document['patched']) == set(PUBLIC),
            'Unexpected platform name release inventory')
    require(all(workbench.checked_digest(document[key]) for key in ('htmlSha256', 'generatorSha256')), 'Invalid documentation digest')
    for row in document['patched'].values():
        require(isinstance(row, dict) and set(row) == {'beforeSha256', 'afterSha256', 'patches'}
                and all(workbench.checked_digest(row[key]) for key in ('beforeSha256', 'afterSha256'))
                and row['beforeSha256'] != row['afterSha256']
                and isinstance(row['patches'], list) and 1 <= len(row['patches']) <= 8, 'Invalid platform name release patch')
        for patch in row['patches']:
            require(isinstance(patch, dict) and set(patch) == {'old', 'new'} and patch['old'] != patch['new']
                    and all(isinstance(v, str) and v and '\r' not in v and '\0' not in v for v in patch.values()), 'Invalid platform name patch anchor')
    return document, raw


def capture(source, document, gid):
    for directory in (APP, APP / 'js'):
        rel.protected_source(directory, gid, directory=True)
    current = {}
    for name in FILES:
        rel.protected_source(APP / name, gid)
        current[name] = rel.regular_file(APP / name).read_bytes()
    candidates = {name: base.patch_source(current[name], document['patched'][name]) for name in PUBLIC}
    candidates[HTML] = rel.regular_file(source / HTML).read_bytes()
    require(rel.raw_hash(candidates[HTML]) == document['htmlSha256'], 'Reviewed architecture HTML differs')
    return current, candidates


def preflight(source, document, manifest, candidates):
    generator = rel.regular_file(source / GENERATOR).read_bytes()
    require(rel.raw_hash(generator) == document['generatorSha256'], 'Architecture generator differs from the reviewed digest')
    for name in PUBLIC:
        if name.endswith('.js'):
            workbench.check_node(['--check', '-'], candidates[name], source, 'JavaScript syntax check failed: ' + name)
    app = json.loads(candidates['manifest.json'], object_pairs_hook=base.unique_object)
    require(app.get('name') == '华北一部酒仙桥人员管理平台' and app.get('short_name') == '人员信息', 'Unexpected mobile application name')
    for name in ('index.html', 'login.html', 'status.html'):
        require(app['name'] in candidates[name].decode('utf-8'), 'Missing platform name: ' + name)
    workbench.check_node(['-', '--check'], generator, source / 'scripts', 'Architecture HTML differs from the reviewed source')
    for name, content in {MANIFEST: manifest, GENERATOR: generator, HTML: candidates[HTML]}.items():
        require(rel.regular_file(source / name).read_bytes() == content, 'Reviewed source changed during preflight: ' + name)


def public_check(values):
    resume.health()
    for name in PUBLIC:
        code, body = helper.get(resume.ORIGIN, '/' + name)
        require(code == 200 and body == values[name], 'Reviewed platform file is not served exactly: ' + name)
    require(helper.get(resume.ORIGIN, '/' + quote(HTML))[0] == 404, 'Architecture HTML must retain its offline access boundary')
    for route in ('/api/data/snapshot.json', '/api/hr/features', '/api/hr/recruitment', '/api/hr/training'):
        require(helper.get(resume.ORIGIN, route)[0] == 401, 'Anonymous access boundary changed')


def publish(current, candidates, gid, pid, timer, backup):
    changed = []
    files = list(FILES)
    workbench.unchanged_service(pid, timer)
    workbench.state_matches(current, gid)
    result = {'status': 'PLATFORM_NAME_OK', 'installedFiles': files, 'serviceRestarted': False, 'sourceProtected': True,
              'staticBackupVerified': True, 'dailyBackupTimerPreserved': True,
              'sha256': {name: rel.raw_hash(candidates[name]) for name in files}}
    receipt = backup / 'PLATFORM_NAME_OK'
    try:
        for name in files:
            changed.append(name)
            resume.atomic_install(APP / name, candidates[name], gid, current[name])
        public_check(candidates)
        workbench.unchanged_service(pid, timer)
        workbench.state_matches(candidates, gid)
        resume.write_private(receipt, (json.dumps(result) + '\n').encode())
        base.sync_parent(receipt)
    except BaseException:
        try:
            workbench.restore(current, candidates, changed, {}, gid, backup)
        finally:
            receipt.unlink(missing_ok=True)
        raise
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--expected-release-sha256', required=True, type=base.reviewed_hash)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--check', action='store_true', help='Read-only preflight; default')
    modes.add_argument('--apply', action='store_true', help='Publish the reviewed application labels')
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
            workbench.unchanged_service(pid, timer)
            if options.apply:
                result = publish(current, candidates, gid, pid, timer, workbench.save_previous(current))
            else:
                result = {'status': 'PLATFORM_NAME_CHECK', 'readyToApply': True, 'serviceRestarted': False}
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
        print('Platform name publication stopped: ' + message, file=sys.stderr)
        sys.exit(1)
