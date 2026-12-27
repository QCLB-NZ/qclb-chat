"""Run the checked-out nginx template on loopback with an ephemeral TLS certificate."""
from contextlib import contextmanager
from hashlib import sha256
from http.client import HTTPConnection, HTTPSConnection
import json
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import subprocess
from tempfile import TemporaryDirectory
import time
from uuid import uuid4

root = Path(__file__).resolve().parents[1]
host = '127.0.0.1'
nginx = os.environ.get('QCLB_TEST_NGINX', 'nginx')


@contextmanager
def child(command, **opts):
    process = subprocess.Popen(command, **opts)
    try:
        yield process
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def configure(folder, ports, upstream):
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:' + host,
                    '-keyout', 'test.key', '-out', 'test.crt'], cwd=folder, stderr=subprocess.PIPE, check=True)
    config = (root / 'deploy/nginx-qclb.conf').read_text(encoding='utf-8')
    for original, local in [
        ('listen 80;', f'listen {host}:{ports[0]};'), ('listen [::]:80;', ''),
        ('listen 443 ssl http2;', f'listen {host}:{ports[1]} ssl http2;'), ('listen [::]:443 ssl http2;', ''),
        ('/etc/letsencrypt/live/chat.0720xxz.com/fullchain.pem', 'test.crt'),
        ('/etc/letsencrypt/live/chat.0720xxz.com/privkey.pem', 'test.key'),
        ('/var/log/nginx/qclb-chat.access.log', 'access.log'),
        ('proxy_pass http://127.0.0.1:8787;', 'proxy_pass ' + upstream + ';'),
    ]:
        if original not in config:
            raise ValueError('Check the isolated nginx substitutions')
        config = config.replace(original, local)
    listeners = [s.strip() for s in config.splitlines() if s.strip().startswith('listen ')]
    if len(listeners) != 2 or any(not line.startswith('listen 127.0.0.1:') for line in listeners):
        raise ValueError('Unexpected listening address')
    (folder / 'nginx.conf').write_text('''daemon off;
master_process off;
pid nginx.pid;
error_log error.log;
events { worker_connections 128; }
http {
    access_log inherited.log;
    client_body_temp_path body;
    proxy_temp_path proxy;
    fastcgi_temp_path fastcgi;
    uwsgi_temp_path uwsgi;
    scgi_temp_path scgi;
''' + config + '\n}\n', encoding='utf-8')


def exercise(folder, ports, token):
    context = ssl.create_default_context(cafile=str(folder / 'test.crt'))
    marker = secrets.token_hex(12)
    headers = {'Authorization':'Bearer ' + token, 'Referer':'https://localhost/' + marker,
               'User-Agent':'proxy-test-' + marker, 'Cookie':'test=' + marker}

    def request(path, status=200, body=None, tls=True, oversized=False, method=None):
        conn = (HTTPSConnection(host, ports[1], context=context, timeout=10) if tls
                else HTTPConnection(host, ports[0], timeout=10))
        try:
            if oversized:
                # Exercise the configured limit using headers alone.
                conn.request('POST', path, headers={'Content-Length':str(9 * 1048576 + 1), 'Expect':'100-continue'})
            else:
                conn.request(method or ('GET' if body is None else 'POST'), path, body=body, headers=headers)
            response = conn.getresponse()
            assert response.status == status, (status, response.status)
            if not tls:
                assert response.getheader('Location') == 'https://chat.0720xxz.com' + path
            else:
                assert 'max-age=31536000' in response.getheader('Strict-Transport-Security', '')
            return response.read()
        finally:
            conn.close()

    request('/?fixture=' + marker, 301, tls=False)
    assert b'<html' in request('/')
    assert json.loads(request('/api/health?test=' + marker))['ok']
    upload = secrets.token_bytes(8 * 1048576 + 16)
    result = json.loads(request('/api/files', body=upload))
    assert (folder / 'data' / 'attachments' / result['id']).read_bytes() == upload
    request('/api/files', 413, oversized=True)
    route = '/api/files/upload'
    start_body = json.dumps({'size':len(upload), 'clientId':str(uuid4())})
    record = json.loads(request(route, body=start_body))
    target = route + '?id=' + record['id']
    part = upload[:record['chunkSize']]
    ack = json.loads(request(target + '&offset=0', method='PUT', body=part))
    resumed = json.loads(request(route, body=start_body))
    assert ack['offset'] == resumed['offset'] == len(part) and resumed['id'] == record['id']
    request(target, method='DELETE')
    assert not (folder / 'data' / 'attachments' / record['id']).exists()
    initial = json.loads(request('/api/messages?since=0&revision=&wait=0'))
    start = time.monotonic()
    poll = json.loads(request('/api/messages?since=0&revision=' + initial['revision'] + '&wait=1'))
    assert not poll['messages'] and time.monotonic() - start >= 0.9
    return marker, record['id'], initial['revision']


def main():
    if not __debug__:
        raise RuntimeError('Run without Python optimization to enable all test assertions')
    with TemporaryDirectory(prefix='qclb-proxy-') as temp:
        folder = Path(temp)
        data = folder / 'data'
        data.mkdir(mode=0o700)
        token = secrets.token_urlsafe(32)
        sessions = {sha256(token.encode()).hexdigest():{'u':'tester', 'exp':int(time.time() * 1000) + 120000}}
        (data / 'db.json').write_text(json.dumps({
            'users':{'tester':{}}, 'sessions':sessions, 'messages':[], 'nextId':1,
        }), encoding='utf-8')
        env = {'PATH':os.environ['PATH'], 'HOST':host, 'PORT':'0', 'QCLB_TRUST_PROXY':'1',
               'QCLB_DATA_DIR':str(data), 'QCLB_REQUIRE_DB':'1'}
        with child(['node', 'server.js'], cwd=root, env=env, stdout=subprocess.PIPE, text=True) as app:
            match = re.search(r'listening on (http://127[.]0[.]0[.]1:[0-9]+) ', app.stdout.readline())
            if not match:
                raise RuntimeError('Local chat startup failed')
            with socket.socket() as http, socket.socket() as https:
                http.bind((host, 0))
                https.bind((host, 0))
                ports = [http.getsockname()[1], https.getsockname()[1]]
                configure(folder, ports, match[1])
            command = [nginx, '-e', 'stderr', '-p', temp + '/', '-c', 'nginx.conf']
            subprocess.run(command + ['-t'], cwd=temp, check=True)
            with child(command, cwd=temp) as proxy:
                until = time.monotonic() + 8
                while True:
                    try:
                        with socket.create_connection((host, ports[0]), timeout=1):
                            break
                    except OSError:
                        if proxy.poll() is not None or time.monotonic() >= until:
                            raise RuntimeError('Local proxy startup failed') from None
                        time.sleep(0.05)
                private = exercise(folder, ports, token)
        access = (folder / 'access.log').read_text()
        inherited = folder / 'inherited.log'
        assert not inherited.exists() or not inherited.stat().st_size, 'Default log unexpectedly used'
        assert all(value not in access for value in (*private, token, host))
        lines = access.splitlines()
        assert len(lines) == 11
        assert all(re.fullmatch(r'\S+ (http|https) (web|api) (GET|POST|PUT|DELETE) \d{3} \d+\.\d+', line)
                   for line in lines)
        print('HTTPS, redirect, HSTS, 8 MiB upload, 413, chunk resume, cancel, long poll and private access log OK')


if __name__ == '__main__':
    main()
