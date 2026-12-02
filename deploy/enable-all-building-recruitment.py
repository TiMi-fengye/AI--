#!/usr/bin/env python3
"""Enable recruitment for every building after verifying the production HTTPS entry."""

import argparse
import contextlib
import http.client
import importlib.util
import json
import os
import pathlib
import re
import signal
import ssl
import sys
from urllib.parse import urlsplit

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('hr_activation_support', pathlib.Path(__file__).with_name('enable-all-building-training.py'))
training = importlib.util.module_from_spec(spec)
spec.loader.exec_module(training)
require, Refused = training.require, training.Refused
PUBLIC_SCRIPT = 'js/hr-development.js'


def activation(raw):
    config = training.decode(raw)
    development = config.get('hrDevelopment', {})
    require(development.get('training') is True and 'pilotBuildings' not in development, 'Training must already be enabled for every building')
    recruitment = development.get('recruitment')
    if recruitment is True:
        return raw
    require(recruitment is False, 'Expected explicit disabled recruitment setting')
    development['recruitment'] = True
    return (json.dumps(config, ensure_ascii=True, allow_nan=False, indent=2) + '\n').encode('utf-8')


def https_origin(value):
    require(not re.search(r'[\s\x00-\x20\x7f?#]', value), 'Invalid HTTPS origin')
    parsed = urlsplit(value)
    require(parsed.scheme == 'https' and parsed.hostname and parsed.username is None and parsed.password is None
            and parsed.path in ('', '/') and (parsed.port is None or 0 < parsed.port < 65536), 'Expected a named HTTPS origin without credentials or a path')
    return parsed.hostname, parsed.port or 443


def check_https(origin, digest):
    hostname, port = origin
    context = ssl.create_default_context()
    require(context.verify_mode == ssl.CERT_REQUIRED and context.check_hostname, 'HTTPS certificate and name verification are required')

    def get(route, expected, limit=65536):
        connection = http.client.HTTPSConnection(hostname, port, context=context, timeout=8)
        try:
            connection.request('GET', route, headers={'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache'})
            response = connection.getresponse()
            require(response.status == expected, 'Unexpected HTTPS response status for ' + route)
            raw = response.read(limit + 1)
            require(len(raw) <= limit, 'Unexpected HTTPS response size')
            return raw
        finally:
            connection.close()

    response = json.loads(get('/api/auth/status', 200))
    require(response.get('ok') is True and response.get('setupRequired') is False and
            response.get('storage') == {'backend': 'mysql', 'model': 'relational', 'readOnly': False}, 'HTTPS entry did not report a healthy relational service')
    require(training.rel.raw_hash(get('/' + PUBLIC_SCRIPT, 200, 1024 * 1024)) == digest, 'HTTPS entry did not serve the reviewed recruitment and training script')
    for route in training.ROUTES:
        get(route, 401)


def check_runtime():
    return training.runtime(recruitment_enabled=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--https-origin', required=True, help='Public origin with a trusted certificate for its hostname or IP')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true', help='Run read-only preflight (default)')
    mode.add_argument('--apply', action='store_true', help='Back up configuration, enable recruitment and restart the existing service')
    options = parser.parse_args()
    origin = https_origin(options.https_origin)
    require(os.name == 'posix' and os.geteuid() == 0, 'Run on the existing Linux server as root')
    import grp
    import pwd
    uid = pwd.getpwnam(training.OWNER).pw_uid
    gid = grp.getgrnam(training.OWNER).gr_gid
    with training.base.publication_lock() if options.apply else contextlib.nullcontext():
        training.base.require_absent(training.rel.HOLD)
        training.verified_release(gid)
        digest = training.reviewed_manifest()['new'][PUBLIC_SCRIPT]
        original = training.read_config(uid)
        candidate = activation(original.raw)
        pid, override = check_runtime()
        port = training.service_port(original, override)
        timer = training.rel.timer_state()
        training.health(port)
        if options.apply:
            training.apply(uid, gid, original, candidate, timer, pid, port, runtime_check=check_runtime,
                           external_check=lambda: check_https(origin, digest),
                           backup=lambda previous: training.backup_config(previous, 'recruitment'), receipt='HR_RECRUITMENT')
            result = {'status': 'HR_RECRUITMENT_ENABLED_OK', 'recruitmentEnabled': True, 'trainingEnabled': True,
                      'allBuildings': True, 'httpsVerified': True, 'serviceRestarted': True,
                      'configurationBackupVerified': True, 'dailyBackupTimerPreserved': True}
        else:
            check_https(origin, digest)
            result = {'status': 'HR_RECRUITMENT_CHECK', 'httpsVerified': True, 'configurationChangeNeeded': candidate != original.raw}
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
        print('Recruitment activation stopped: ' + message, file=sys.stderr)
        sys.exit(1)
