#!/usr/bin/env python3
"""Add trusted HTTPS and ACME renewal to the existing HR Nginx site."""

import argparse
import datetime
import json
import os
import pathlib
import re
import signal
import stat
import subprocess
import sys
import tempfile

IP = '123.56.175.4'
ORIGIN = 'https://' + IP
SITE = pathlib.Path('/etc/nginx/sites-available/hr-system')
ENABLED = pathlib.Path('/etc/nginx/sites-enabled/hr-system')
WEBROOT = pathlib.Path('/var/www/hr-system-acme')
ACME = pathlib.Path('/etc/hr-system-acme')
CERTBOT = '/snap/bin/certbot'
NGINX = '/usr/sbin/nginx'
SYSTEMCTL = '/usr/bin/systemctl'
CERT_NAME = 'hr-system-ip'
UNIT = 'hr-system-acme'
UNITS = pathlib.Path('/etc/systemd/system')
LOGS = pathlib.Path('/var/log/hr-system-acme')
WORK = pathlib.Path('/var/lib/hr-system-acme')
BACKUPS = pathlib.Path('/root/hr-system-backups')
MARKER = '# HR managed public IP TLS v1'
CHALLENGE = f'''    location ^~ /.well-known/acme-challenge/ {{
        root {WEBROOT.as_posix()};
        default_type text/plain;
        try_files $uri =404;
    }}
'''
CERT_BASE = ACME / 'live' / CERT_NAME
CERT_OPTIONS = f'    ssl_certificate {CERT_BASE.as_posix()}/fullchain.pem;\n    ssl_certificate_key {CERT_BASE.as_posix()}/privkey.pem;\n    ssl_protocols TLSv1.2 TLSv1.3;\n'
RENEW_HOOK = f'{NGINX} -t && {SYSTEMCTL} reload nginx'
EXPECTED_STORAGE = {'backend': 'mysql', 'model': 'relational', 'readOnly': False}


class Refused(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def run(args, failure, timeout=30):
    try:
        result = subprocess.run([str(arg) for arg in args], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise Refused(failure) from None
    require(result.returncode == 0, failure)
    return result.stdout


def sync_dir(parent):
    fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def install(path, raw, mode):
    fd, name = tempfile.mkstemp(prefix='.hr-https-', dir=path.parent)
    pending = pathlib.Path(name)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(raw)
            stream.flush()
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
        os.replace(pending, path)
        sync_dir(path.parent)
    finally:
        pending.unlink(missing_ok=True)


def site_bytes():
    require(SITE.parent.resolve() == SITE.parent and ENABLED.resolve() == SITE, 'Expected existing HR Nginx site is unavailable')
    info = SITE.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == 0 and info.st_gid == 0
            and not stat.S_IMODE(info.st_mode) & 0o022 and info.st_size < 65536, 'Unexpected HR Nginx file permissions')
    return SITE.read_bytes(), stat.S_IMODE(info.st_mode)


def create_site_variants(raw):
    text = raw.decode('utf-8')
    plain = re.sub(r'(?m)#.*$', '', text)
    require(re.fullmatch(r'\s*server\s*\{.*\}\s*', plain, flags=re.S) is not None and
            len(re.findall(r'\bserver\s*\{', plain)) == 1, 'Expected one stand-alone HTTP HR server block')
    listeners = [value.split() for value in re.findall(r'(?m)^\s*listen\s+([^;]+);', plain)]
    endpoints = [value[0] for value in listeners if value]
    require('80' in endpoints and len(listeners) == len(set(endpoints)) and
            set(endpoints) <= {'80', '[::]:80'} and all(value[1:] in ([], ['default_server']) for value in listeners),
            'Unexpected HR HTTP listen directives')
    names = re.findall(r'(?m)^\s*server_name\s+([^;]+);', plain)
    require(names == [IP] or (names == ['_'] and all(value[1:] == ['default_server'] for value in listeners)),
            'Unexpected HR Nginx server name')
    locations = list(re.finditer(r'(?m)^([ \t]*)location[ \t]+/[ \t]*\{[ \t]*$', text))
    require(len(locations) == 1 and len(re.findall(r'\blocation\s+', plain)) == 1, 'Unexpected HR locations')
    loc = locations[0]
    close = re.search(r'(?m)^' + re.escape(loc[1]) + r'\}[ \t]*$', text[loc.end():])
    require(close is not None, 'Unexpected HR locations')
    body = text[loc.end():loc.end() + close.start()]
    require('{' not in body and '}' not in body and re.findall(r'\bproxy_pass\s+http://127\.0\.0\.1:([0-9]{1,5});', body)
            and len(re.findall(r'\bproxy_pass\s+', body)) == 1, 'Expected one local HR proxy')
    require(re.findall(r'(?im)^\s*proxy_set_header\s+x-forwarded-proto\s+([^;]+);', plain) == ['$scheme']
            and re.findall(r'(?im)^\s*proxy_set_header\s+host\s+([^;]+);', plain) in (['$host'], ['$http_host']),
            'Review Host and X-Forwarded-Proto proxy directives')
    require(not re.search(r'\b(?:include|rewrite|return|error_page|proxy_redirect|ssl_certificate)\s+', plain),
            'Unexpected HR HTTP directives')
    http = text[:loc.start()] + CHALLENGE + text[loc.start():]
    tls = re.sub(r'(?m)^([ \t]*listen[ \t]+)80(?:[ \t]+default_server)?[ \t]*;', r'\g<1>443 ssl default_server;', text, count=1)
    tls = re.sub(r'(?m)^([ \t]*listen[ \t]+)\[::\]:80(?:[ \t]+default_server)?[ \t]*;', r'\g<1>[::]:443 ssl default_server;', tls, count=1)
    tls = re.sub(r'(?m)^([ \t]*server_name[ \t]+)(?:' + re.escape(IP) + r'|_)[ \t]*;[ \t]*\n',
                 lambda match: match[1] + IP + ';\n' + CERT_OPTIONS, tls, count=1)
    require(CERT_OPTIONS in tls, 'Cannot add certificate paths to the HR Nginx site')
    redirect = (text[:loc.start()] + CHALLENGE + loc[1] + 'location / {\n'
                + loc[1] + f'    return 308 {ORIGIN}$request_uri;\n' + loc[1] + '}' + text[loc.end() + close.end():])
    return tuple(value.encode('utf-8') for value in (
        http, http.rstrip() + '\n\n' + MARKER + '\n' + tls, redirect.rstrip() + '\n\n' + MARKER + '\n' + tls))


def reload_nginx():
    run([NGINX, '-t'], 'Nginx rejected the staged site')
    run([SYSTEMCTL, 'reload', 'nginx'], 'Nginx did not reload')


def system_state(unit, expected):
    output = run([SYSTEMCTL, 'show', unit, '-p', 'ActiveState', '--value'], 'Cannot read service state')
    require(output.strip().decode() == expected, f'Expected {unit} to be {expected}')


def admin_dir(path, mode):
    try:
        path.mkdir(mode=mode)
    except FileExistsError:
        pass
    else:
        path.chmod(mode)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_gid == 0
            and stat.S_IMODE(info.st_mode) == mode, 'Unexpected ACME directory ownership or permissions')


def connect(scheme, route, connect_ip=None):
    origin = scheme + '://' + IP
    args = ['/usr/bin/curl', '--disable', '-fsS', '--noproxy', '*', '--max-time', '10', '-H', 'Cache-Control: no-cache']
    if connect_ip:
        args += ['--resolve', f'{IP}:{443 if scheme == "https" else 80}:{connect_ip}']
        if scheme == 'https':
            args += ['--retry', '5', '--retry-all-errors', '--retry-delay', '1', '--retry-max-time', '8']
    return run(args + [origin + route], f'{scheme.upper()} endpoint is unavailable or untrusted', 22)


def health(scheme, connect_ip=None):
    value = json.loads(connect(scheme, '/api/auth/status', connect_ip))
    require(value.get('ok') is True and value.get('setupRequired') is False and value.get('storage') == EXPECTED_STORAGE,
            'The site is not serving the expected relational HR application')


def certbot_arguments():
    reported = run([CERTBOT, '--version'], 'Install the official Certbot Snap first').decode()
    version = re.search(r'\bcertbot\s+(\d+)\.(\d+)', reported)
    require(version and tuple(map(int, version.groups())) >= (5, 4), 'Certbot 5.4 or later is required')
    return [CERTBOT, '--config-dir', str(ACME), '--work-dir', str(WORK), '--logs-dir', str(LOGS)]


def renew_units(base):
    service = (
        '[Unit]\nDescription=Renew the HR public IP certificate\nWants=network-online.target\n'
        'After=network-online.target nginx.service\n\n[Service]\nType=oneshot\n'
        f'ExecStart={" ".join(base)} renew --cert-name {CERT_NAME} --quiet --no-directory-hooks '
        f'--no-random-sleep-on-renew --deploy-hook "{RENEW_HOOK}"\n'
    )
    timer = ('[Unit]\nDescription=Check renewal of the HR public IP certificate every six hours\n\n'
             '[Timer]\nOnCalendar=*-*-* 00,06,12,18:35:00\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n')
    return {UNITS / (UNIT + '.service'): service.encode(), UNITS / (UNIT + '.timer'): timer.encode()}


def firewall():
    line = run(['/usr/sbin/ufw', 'status'], 'Cannot check the existing firewall').splitlines()[0]
    require(line == b'Status: active', 'Expected active UFW. Review HTTPS access for this server')
    run(['/usr/sbin/ufw', 'allow', 'proto', 'tcp', 'from', '0.0.0.0/0', 'to', 'any', 'port', '443',
         'comment', 'HR public HTTPS'], 'UFW could not allow HTTPS')


def save_site(raw):
    info = BACKUPS.stat()
    require(BACKUPS.resolve() == BACKUPS and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700,
            'Private rollback directory is required')
    stamp = datetime.datetime.now().strftime('%Y-%m-%d-hr-ip-https-%H%M%S-')
    target = pathlib.Path(tempfile.mkdtemp(prefix=stamp, dir=BACKUPS)) / 'nginx-site.before'
    install(target, raw, 0o600)
    require(target.read_bytes() == raw, 'Nginx site backup did not verify')
    return target


def publish_http_and_tls(raw, mode, variants):
    challenge_only, both, _ = variants
    base = certbot_arguments()
    units = renew_units(base)
    require(not any(os.path.lexists(path) for path in units), 'HR ACME systemd unit already exists')
    require(not run(['/usr/bin/ss', '-H', '-ltn', 'sport = :443'], 'Cannot check port 443').strip(), 'Port 443 is already in use')
    for folder in (ACME, WORK, LOGS):
        admin_dir(folder, 0o700)
    admin_dir(WEBROOT, 0o755)
    saved = save_site(raw)
    installed = []
    timer_started = False
    try:
        require(site_bytes() == (raw, mode), 'HR Nginx site changed during preflight')
        install(SITE, challenge_only, mode)
        reload_nginx()
        health('http', '127.0.0.1')
        issue = base + ['certonly', '--non-interactive', '--agree-tos', '--register-unsafely-without-email',
                        '--preferred-profile', 'shortlived', '--webroot', '--webroot-path', str(WEBROOT),
                        '--cert-name', CERT_NAME, '--ip-address', IP, '--no-directory-hooks']
        run(issue + ['--dry-run'], 'ACME staging check failed. Review Certbot logs and port 80', 240)
        run(issue, 'Trusted IP certificate could not be issued. Review Certbot logs', 240)
        require(site_bytes() == (challenge_only, mode), 'HR Nginx site changed during certificate issuance')
        install(SITE, both, mode)
        reload_nginx()
        health('https', '127.0.0.1')
        health('http', '127.0.0.1')
        run(base + ['renew', '--cert-name', CERT_NAME, '--dry-run', '--no-directory-hooks', '--no-random-sleep-on-renew'],
            'The IP renewal dry run failed. Review Certbot logs', 240)
        for path, content in units.items():
            require(not os.path.lexists(path), 'HR ACME systemd unit appeared during setup')
            installed.append(path)
            install(path, content, 0o644)
        run([SYSTEMCTL, 'daemon-reload'], 'Cannot load the HR renewal units')
        run([SYSTEMCTL, 'start', UNIT + '.service'], 'HR renewal service trial failed', 240)
        timer_started = True
        run([SYSTEMCTL, 'enable', '--now', UNIT + '.timer'], 'Cannot enable the HR renewal timer')
        system_state(UNIT + '.timer', 'active')
        firewall()
    except (Exception, KeyboardInterrupt):
        try:
            observed, observed_mode = site_bytes()
            require(observed_mode == mode and observed in (raw, challenge_only, both), 'HR HTTPS rollback needs site review')
            if observed != raw:
                install(SITE, saved.read_bytes(), mode)
                reload_nginx()
        finally:
            if timer_started:
                run([SYSTEMCTL, 'disable', '--now', UNIT + '.timer'], 'HR HTTPS rollback needs timer review')
            for path in installed:
                if path.exists():
                    require(path.read_bytes() == units[path], 'HR HTTPS rollback needs review of the renewal units')
                    path.unlink()
            if installed:
                run([SYSTEMCTL, 'daemon-reload'], 'HR HTTPS rollback needs systemd review')
        raise
    return {'status': 'HR_IP_HTTPS_READY', 'url': ORIGIN, 'renewalTimer': UNIT + '.timer',
            'localTlsVerified': True, 'renewalDryRunPassed': True, 'httpRedirectEnabled': False}


def verify_redirect():
    value = run(['/usr/bin/curl', '--disable', '-sS', '--noproxy', '*', '--max-time', '8',
                 '--resolve', IP + ':80:127.0.0.1', '--output', '/dev/null', '--write-out',
                 '%{http_code} %{redirect_url}', 'http://' + IP + '/login.html'],
                'Cannot verify the HTTP redirect')
    require(value.decode() == '308 ' + ORIGIN + '/login.html', 'Unexpected HR HTTP redirect')


def redirect_http(raw, mode):
    text = raw.decode('utf-8')
    require(text.count(MARKER) == 1 and CERT_OPTIONS in text, 'Run the reviewed HR IP HTTPS setup first')
    http, _ = text.split('\n\n' + MARKER + '\n')
    require(CHALLENGE in http, 'Expected ACME challenge route is missing')
    origin_http = http.replace(CHALLENGE, '', 1).rstrip().encode() + b'\n'
    already = b'    return 308 ' + ORIGIN.encode() + b'$request_uri;' in origin_http
    if not already:
        _, both, target = create_site_variants(origin_http)
        require(raw.rstrip() == both.rstrip(), 'The staged HR HTTPS site differs; review before redirecting')
    health('https', '127.0.0.1')
    system_state(UNIT + '.timer', 'active')
    if not already:
        saved = save_site(raw)
        try:
            require(site_bytes() == (raw, mode), 'HR Nginx site changed during preflight')
            install(SITE, target, mode)
            reload_nginx()
            health('https', '127.0.0.1')
            verify_redirect()
        except (Exception, KeyboardInterrupt):
            require(site_bytes() in ((target, mode), (raw, mode)), 'HR redirect rollback needs site review')
            install(SITE, saved.read_bytes(), mode)
            reload_nginx()
            raise
    else:
        verify_redirect()
    return {'status': 'HR_IP_HTTPS_REDIRECT_OK', 'url': ORIGIN, 'httpRedirectEnabled': True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true')
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--redirect', action='store_true')
    options = parser.parse_args()
    require(os.name == 'posix' and os.geteuid() == 0, 'Run on the HR server as root')
    import fcntl

    descriptor = os.open('/run/hr-system-https.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'a+b') as lock:
        info = os.fstat(lock.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and
                stat.S_IMODE(info.st_mode) == 0o600, 'Unexpected site configuration lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        system_state('nginx', 'active')
        raw, permissions = site_bytes()
        if options.check:
            certbot_arguments()
            if MARKER.encode() in raw:
                health('https', '127.0.0.1')
                system_state(UNIT + '.timer', 'active')
            else:
                create_site_variants(raw)
                health('http', '127.0.0.1')
            result = {'status': 'HR_IP_HTTPS_CHECK_OK', 'configured': MARKER.encode() in raw}
        elif options.redirect:
            result = redirect_http(raw, permissions)
        else:
            health('http', '127.0.0.1')
            result = publish_http_and_tls(raw, permissions, create_site_variants(raw))
    print(json.dumps(result), flush=True)


if __name__ == '__main__':
    os.umask(0o077)

    def interrupted(signum, frame):
        raise KeyboardInterrupt()

    for signum in ('SIGTERM', 'SIGHUP'):
        if hasattr(signal, signum):
            signal.signal(getattr(signal, signum), interrupted)
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        detail = str(error) if isinstance(error, Refused) else type(error).__name__
        print('HR HTTPS setup stopped: ' + detail, file=sys.stderr)
        sys.exit(1)
