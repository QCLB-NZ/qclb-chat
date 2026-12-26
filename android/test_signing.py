"""Exercise offline release checks with a disposable, never-published test signer."""
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from apk_info import check_assets, inspect, InvalidPackage

root = Path(__file__).resolve().parent
with TemporaryDirectory(prefix='qclb-apk-test-') as scratch:
    base = Path(scratch)
    key = base / 'ephemeral.p12'
    password = secrets.token_hex(16)
    env = dict(os.environ, QCLB_TEMP_TEST_PASSWORD=password)
    subprocess.run(['keytool', '-genkeypair', '-keystore', str(key), '-alias', 'test',
                    '-keyalg', 'RSA', '-keysize', '3072', '-validity', '1',
                    '-dname', 'CN=QCLB disposable test only', '-storetype', 'PKCS12',
                    '-storepass:env', 'QCLB_TEMP_TEST_PASSWORD'], env=env, check=True, capture_output=True)
    der = subprocess.check_output(['keytool', '-exportcert', '-keystore', str(key), '-alias', 'test',
                                   '-storepass:env', 'QCLB_TEMP_TEST_PASSWORD'], env=env)
    fingerprint = sha256(der).hexdigest()

    def run(out, pin, *other, expect=0):
        proc = subprocess.run([sys.executable, str(root / 'sign_release.py'), '--keystore', str(key),
                               '--alias', 'test', '--certificate', pin, '--output', str(out), *other],
                              input=password + '\n', text=True, capture_output=True, timeout=90)
        assert password not in proc.stdout + proc.stderr
        if proc.returncode != expect:
            raise RuntimeError('签名演练的命令状态错误')

    output = base / 'result'
    run(output, fingerprint)
    [apk] = output.glob('*.apk')
    info = json.loads((output / 'APK-INFO.json').read_text())
    assert info['package'] == 'com.qclb.chat' and not info['debuggable']
    assert info['certificateSha256'] == fingerprint == inspect(apk)['certificateSha256']
    assert sha256(apk.read_bytes()).hexdigest() == info['fileSha256']
    assert info['assets'] == check_assets(apk)
    assert (output / 'SHA256SUMS').read_text().strip() == info['fileSha256'] + '  ' + apk.name
    run(output, fingerprint, expect=1)
    run(base / 'wrong-pin', 'f'*64, expect=1)
    run(base / 'same-version', fingerprint, '--previous', str(apk), expect=1)
    assert not (base / 'wrong-pin').exists() and not (base / 'same-version').exists()
    with ZipFile(apk, 'a') as archive:
        archive.writestr('assets/unexpected.js', 'test')
    try:
        check_assets(apk)
        raise AssertionError('额外文件未被拒绝')
    except InvalidPackage:
        pass
    print('Disposable signing, certificate, package, assets, checksum, existing output and version checks OK')
