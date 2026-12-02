'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const python = process.platform === 'win32' ? 'python' : 'python3';
const script = path.resolve(__dirname, '../deploy/enable-hr-ip-https.py');
const bridge = `
import importlib.util, json, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('hr_ip_https', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
raw = '''# Reviewed HR site
server {
    listen 80;
    listen [::]:80;
    server_name 123.56.175.4;
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:18080;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
'''.encode()
exec(sys.stdin.buffer.read().decode('utf-8'))
`;

function invoke(code) {
  const result = spawnSync(python, ['-c', bridge, script], { input: code, encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('HR HTTPS rendering retains the HTTP site during certificate issuance', () => {
  const [http, both, redirect] = invoke(String.raw`
print(json.dumps([variant.decode() for variant in m.create_site_variants(raw)]))
`);
  const marker = '# HR managed public IP TLS v1';
  const [existing, tls] = both.split(`\n\n${marker}\n`);
  const [redirectHttp, redirectTls] = redirect.split(`\n\n${marker}\n`);

  assert.equal(`${existing}\n`, http);
  assert.equal(tls, redirectTls);
  for (const site of [http, redirectHttp]) {
    assert.match(site, /listen 80;/);
    assert.match(site, /listen \[::\]:80;/);
    assert.match(site, /location \^~ \/\.well-known\/acme-challenge\/ \{\s+root \/var\/www\/hr-system-acme;\s+default_type text\/plain;\s+try_files \$uri =404;/);
  }
  assert.match(http, /proxy_pass http:\/\/127\.0\.0\.1:18080;/);
  assert.doesNotMatch(http, /return 308|ssl_certificate/);
  assert.match(tls, /listen 443 ssl default_server;/);
  assert.match(tls, /ssl_certificate \/etc\/hr-system-acme\/live\/hr-system-ip\/fullchain\.pem;/);
  assert.match(tls, /ssl_certificate_key \/etc\/hr-system-acme\/live\/hr-system-ip\/privkey\.pem;/);
  assert.match(tls, /client_max_body_size 25m;/);
  assert.match(tls, /proxy_pass http:\/\/127\.0\.0\.1:18080;/);
  assert.match(tls, /proxy_set_header Host \$http_host;/);
  assert.match(tls, /proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
  assert.match(tls, /proxy_set_header X-Forwarded-Proto \$scheme;/);
  assert.match(redirectHttp, /return 308 https:\/\/123\.56\.175\.4\$request_uri;/);
  assert.doesNotMatch(redirectHttp, /proxy_pass|return 308[^;]*\$host/);
});

test('HR HTTPS rendering refuses a different site or an untrusted protocol header', () => {
  const refused = invoke(String.raw`
cases = {
    'wrong host': raw.replace(b'123.56.175.4', b'other.example'),
    'wrong upstream': raw.replace(b'127.0.0.1', b'192.0.2.1'),
    'untrusted scheme': raw.replace(b'$scheme;', b'$http_x_forwarded_proto;'),
    'multiple sites': raw + raw,
    'extra location': raw.replace(b'    location / {', b'    location /secret {}\n    location / {'),
}
for name, content in cases.items():
    try:
        m.create_site_variants(content)
    except m.Refused:
        continue
    raise AssertionError('unexpected site accepted: ' + name)
print(json.dumps(list(cases)))
`);
  assert.equal(refused.length, 5);
});

test('local HTTPS probes allow reload to settle and retain certificate verification', () => {
  const args = invoke(String.raw`
m.run = lambda args, failure, timeout: json.dumps(args).encode()
print(m.connect('https', '/api/auth/status', '127.0.0.1').decode())
`);
  assert.ok(args.includes('--retry-all-errors'));
  assert.ok(args.includes('123.56.175.4:443:127.0.0.1'));
  assert.ok(args.includes('https://123.56.175.4/api/auth/status'));
  assert.ok(!args.includes('-k') && !args.includes('--insecure'));
});

test('the live default IPv4 and IPv6 HTTP site gains a named TLS listener', () => {
  const [http, both, redirect] = invoke(String.raw`
default = raw.replace(b'listen 80;', b'listen 80 default_server;').replace(b'listen [::]:80;', b'listen [::]:80 default_server;')
default = default.replace(b'server_name 123.56.175.4;', b'server_name _;').replace(b'$http_host;', b'$host;')
print(json.dumps([value.decode() for value in m.create_site_variants(default)]))
`);
  assert.match(http, /listen 80 default_server;\s+listen \[::\]:80 default_server;\s+server_name _;/);
  assert.match(both, /listen 443 ssl default_server;\s+listen \[::\]:443 ssl default_server;\s+server_name 123\.56\.175\.4;/);
  assert.match(redirect, /return 308 https:\/\/123\.56\.175\.4\$request_uri;/);
});

test('HR HTTPS restores the original HTTP site when TLS health validation fails', () => {
  const events = invoke(String.raw`
with tempfile.TemporaryDirectory(prefix='hr-ip-https-test-') as directory:
    root = pathlib.Path(directory)
    m.SITE = root / 'site'
    m.SITE.write_bytes(raw)
    backed_up = root / 'before'
    mode = 0o644
    variants = m.create_site_variants(raw)
    challenge, both, _ = variants
    events = []

    def install(target, content, permissions):
        assert target == m.SITE and permissions == mode
        target.write_bytes(content)
        events.append({challenge: 'staged challenge', both: 'staged TLS', raw: 'restored HTTP'}[content])

    def save(content):
        assert content == raw
        backed_up.write_bytes(content)
        events.append('backup')
        return backed_up

    def health(scheme, address):
        assert address == '127.0.0.1'
        if scheme == 'https':
            assert m.SITE.read_bytes() == both
            events.append('TLS failed')
            raise m.Refused('synthetic TLS health failure')
        assert m.SITE.read_bytes() == challenge
        events.append('HTTP health')

    def run(args, failure, timeout=30):
        if pathlib.PurePosixPath(args[0]).name == 'ss':
            return b''
        if 'certonly' in args:
            assert m.SITE.read_bytes() == challenge and m.IP in args and 'shortlived' in args
            events.append('ACME dry run' if '--dry-run' in args else 'certificate issued')
            return b''
        raise AssertionError('unexpected command: ' + str(args))

    m.certbot_arguments = lambda: [m.CERTBOT]
    m.renew_units = lambda _: {}
    m.admin_dir = lambda *_: None
    m.save_site = save
    m.site_bytes = lambda: (m.SITE.read_bytes(), mode)
    m.install = install
    m.reload_nginx = lambda: events.append('reload')
    m.health = health
    m.run = run
    try:
        m.publish_http_and_tls(raw, mode, variants)
    except m.Refused as error:
        assert str(error) == 'synthetic TLS health failure'
    else:
        raise AssertionError('TLS health failure did not block publication')
    assert m.SITE.read_bytes() == backed_up.read_bytes() == raw
    print(json.dumps(events))
`);
  assert.deepEqual(events, [
    'backup', 'staged challenge', 'reload', 'HTTP health', 'ACME dry run', 'certificate issued',
    'staged TLS', 'reload', 'TLS failed', 'restored HTTP', 'reload',
  ]);
});

test('an already redirected HR site must still serve the expected live 308', () => {
  const events = invoke(String.raw`
_, _, redirect = m.create_site_variants(raw)
events = []
m.health = lambda scheme, address: events.append([scheme, address])
m.system_state = lambda unit, expected: events.append([unit, expected])
def run(args, failure, timeout=30):
    assert args[-1] == 'http://' + m.IP + '/login.html'
    assert '-L' not in args and '--location' not in args
    events.append('check redirect')
    return b'200 '
m.run = run
try:
    m.redirect_http(redirect, 0o644)
except m.Refused as error:
    assert 'redirect' in str(error)
else:
    raise AssertionError('incorrect live redirect was accepted')
print(json.dumps(events))
`);
  assert.deepEqual(events, [['https', '127.0.0.1'], ['hr-system-acme.timer', 'active'], 'check redirect']);
});
