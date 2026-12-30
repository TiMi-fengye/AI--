#!/usr/bin/env python3
"""Retire only the org chart, preserving the deployed index variant and all business data."""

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
spec = importlib.util.spec_from_file_location('org_static_support', pathlib.Path(__file__).with_name('apply-workbench.py'))
wb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wb)
rel, resume, base, helper, require, Refused = wb.rel, wb.resume, wb.base, wb.helper, wb.require, wb.Refused
APP, OWNER, HTML, GENERATOR = wb.APP, wb.OWNER, wb.HTML, wb.GENERATOR
MANIFEST = 'deploy/remove-org-release.json'
RETIRED = 'js/org.js'
PUBLIC = ('css/style.css', 'css/workbench.css', 'js/auth.js', 'js/store.js', 'js/app.js',
          'js/workbench.js', 'status.html', 'index.html', 'sw.js')
FILES = (*PUBLIC, HTML)
SUCCESS = 'ORG_REMOVAL_OK'


def load_release(source, expected):
    path = rel.regular_file(source / MANIFEST)
    require(path.stat().st_size <= 16384, 'Unexpected manifest size')
    raw = path.read_bytes()
    require(rel.raw_hash(raw) == expected, 'Manifest differs from reviewed release')
    doc = json.loads(raw, object_pairs_hook=base.unique_object)
    require(isinstance(doc, dict) and set(doc) == {'schemaVersion', 'before', 'after', 'patched', 'generatorSha256'}
            and type(doc['schemaVersion']) is int and doc['schemaVersion'] == 1
            and isinstance(doc['patched'], dict) and set(doc['patched']) == {'js/store.js'}
            and wb.checked_digest(doc['generatorSha256']), 'Unexpected manifest')
    for key, names in [('before', (*FILES, RETIRED)), ('after', FILES)]:
        hashes = doc[key]
        require(isinstance(hashes, dict) and set(hashes) == set(names)
                and all(wb.checked_digest(v) for v in hashes.values()), 'Unexpected static inventory')
    return doc


def updated_index(raw):
    # Keep the live resume bundle, personnel search and every unrelated reference intact.
    tag = b'<script src="js/org.js?v=20261112org"></script>'
    require(raw.count(tag) == 1, 'Expected a single chart script')
    raw = raw.replace(tag, b'')
    for asset in ('css/style.css', 'css/workbench.css', 'js/store.js', 'js/auth.js', 'js/app.js', 'js/workbench.js'):
        prefix = asset.encode() + b'?v='
        require(raw.count(prefix) == 1, 'Missing or ambiguous asset version: ' + asset)
        start = raw.index(prefix) + len(prefix)
        raw = raw[:start] + b'20261230-nav' + raw[raw.index(b'"', start):]
    require(b'js/org.js' not in raw, 'Unexpected chart reference')
    return raw


def capture(source, doc, gid):
    for directory in (APP, APP / 'css', APP / 'js'):
        rel.protected_source(directory, gid, directory=True)
    current, candidates = {}, {}
    for name in (*FILES, RETIRED):
        rel.protected_source(APP / name, gid)
        current[name] = rel.regular_file(APP / name).read_bytes()
        require(rel.raw_hash(current[name]) == doc['before'][name], 'Production baseline changed: ' + name)
    for name in FILES:
        data = updated_index(current[name]) if name == 'index.html' else rel.regular_file(source / name).read_bytes()
        require(rel.raw_hash(data) == doc['after'][name], 'Reviewed candidate changed: ' + name)
        candidates[name] = data
    # Keep the store change reversible against the previous personnel release.
    require(base.patch_source(current['js/store.js'], doc['patched']['js/store.js']) == candidates['js/store.js'],
            'Personnel store patch differs from the reviewed source')
    candidates[RETIRED] = None
    return current, candidates


def preflight(source, doc, candidates):
    generator = rel.regular_file(source / GENERATOR).read_bytes()
    require(rel.raw_hash(generator) == doc['generatorSha256'], 'Architecture generator changed')
    for name in PUBLIC:
        if name.endswith('.js'):
            wb.check_node(['--check', '-'], candidates[name], source, 'Invalid JavaScript: ' + name)
    wb.check_node(['-', '--check'], generator, source / 'scripts', 'Architecture HTML differs from the reviewed source')


def public_check(values):
    resume.health()
    for name in (*PUBLIC, RETIRED):
        code, body = helper.get(resume.ORIGIN, '/' + name)
        if values[name] is None:
            require(code == 404, 'Retired script is still served')
        else:
            require(code == 200 and body == values[name], 'Unexpected static response: ' + name)
    require(helper.get(resume.ORIGIN, '/login.html')[0] == 200, 'Login unavailable')
    require(helper.get(resume.ORIGIN, '/' + quote(HTML))[0] == 404, 'Offline HTML access changed')
    for route in ('/api/data/snapshot.json', '/api/hr/features', '/api/hr/recruitment', '/api/hr/training'):
        require(helper.get(resume.ORIGIN, route)[0] == 401, 'Anonymous access boundary changed')


def publish(current, candidates, gid, pid, timer, backup):
    wb.unchanged_service(pid, timer)
    wb.state_matches(current, gid)
    target = APP / RETIRED
    info = rel.regular_file(target).stat()
    changed = []
    receipt = backup / SUCCESS
    result = {'status': SUCCESS, 'backup': str(backup), 'removedFiles': [RETIRED], 'installedFiles': list(FILES),
              'serviceRestarted': False, 'staticBackupVerified': True, 'businessDataWritten': False,
              'sourceProtected': True, 'dailyBackupTimerPreserved': True,
              'sha256': {name: rel.raw_hash(candidates[name]) for name in FILES}}
    try:
        for name in FILES:
            changed.append(name)
            resume.atomic_install(APP / name, candidates[name], gid, current[name])
        # Retire only the file verified before publication, after the new index is in place.
        base.remove_new(target, current[RETIRED], gid, (info.st_dev, info.st_ino))
        public_check(candidates)
        wb.unchanged_service(pid, timer)
        wb.state_matches(candidates, gid)
        resume.write_private(receipt, (json.dumps(result) + '\n').encode())
        base.sync_parent(receipt)
    except BaseException:
        try:
            try:
                if not target.exists():
                    base.install_new(target, current[RETIRED], gid)
            finally:
                # Also verifies the restored script, flagging any concurrent foreign change.
                wb.restore(current, candidates, changed, {}, gid, backup)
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
    modes.add_argument('--apply', action='store_true', help='Remove the reviewed org chart assets')
    options = parser.parse_args()
    require(os.name == 'posix' and os.geteuid() == 0, 'Run on the existing Linux server as root')
    source = helper.checked_path(options.source, 'dir')
    require(source != APP and APP not in source.parents and source not in APP.parents, 'Use a separate reviewed release directory')
    import grp
    gid = grp.getgrnam(OWNER).gr_gid
    document = load_release(source, options.expected_release_sha256)
    with base.publication_lock() if options.apply else contextlib.nullcontext():
        with resume.publication_lock() if options.apply else contextlib.nullcontext():
            base.require_absent(rel.HOLD)
            pid, timer = resume.process_state(), rel.timer_state()
            current, candidates = capture(source, document, gid)
            public_check(current)
            preflight(source, document, candidates)
            wb.unchanged_service(pid, timer)
            if options.apply:
                result = publish(current, candidates, gid, pid, timer, wb.save_previous(current))
            else:
                result = {'status': 'ORG_REMOVAL_CHECK', 'readyToApply': True, 'serviceRestarted': False}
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
        print('Org removal stopped: ' + message, file=sys.stderr)
        sys.exit(1)
