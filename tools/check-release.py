"""Verify the exact ZIP built for a release. Run only on this checkout's own build."""
from hashlib import sha256
import json
from pathlib import Path
import shutil
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
version = json.loads((root / 'package.json').read_text(encoding='utf-8'))['version']
directory = Path(sys.argv[1]) if len(sys.argv) > 1 else root / 'dist'
package = directory / f'QCLB-Chat-v{version}.zip'
notes = (root / 'docs/RELEASE.md').read_text(encoding='utf-8')
if notes.splitlines()[0] != f'# QCLB Chat v{version}' or package.name not in notes:
    raise ValueError('Check the release notes version and ZIP filename')
if f'QCLB-Chat-v{version}-android-debug.apk' not in notes:
    raise ValueError('Check the Android filename in the release notes')

with TemporaryDirectory(prefix='qclb-package-check-') as temporary:
    scratch = Path(temporary)
    subprocess.run([sys.executable, str(root / 'tools/package-release.py'), str(scratch)], check=True)
    digest = sha256(package.read_bytes()).hexdigest()
    if digest != sha256((scratch / package.name).read_bytes()).hexdigest():
        raise ValueError('Release ZIP differs from the repeat build')

    with ZipFile(package) as archive:
        seen = set()
        for entry in archive.infolist():
            parts = entry.filename.split('/')
            if (parts[0] != 'QCLB-Chat' or len(parts) < 2 or any(p in ('', '.', '..') for p in parts)
                    or '\\' in entry.filename or ':' in entry.filename or entry.filename.casefold() in seen
                    or not stat.S_ISREG(entry.external_attr >> 16)):
                raise ValueError('Unexpected ZIP entry')
            seen.add(entry.filename.casefold())
            path = root.joinpath(*parts[1:])
            if not path.is_file() or path.is_symlink():
                raise ValueError('Unexpected source file')
            data = path.read_bytes()
            if entry.filename.endswith('.cmd'):
                data = data.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
            if archive.read(entry) != data:
                raise ValueError('ZIP file does not match its source')
        # A repeatable build can still omit the same file twice. Match the
        # Android asset check against the workspace, independent of git ls-files.
        frontend = {'QCLB-Chat/' + p.relative_to(root).as_posix()
                    for p in (root / 'public').rglob('*') if p.is_file()}
        packaged = {name for name in archive.namelist() if name.startswith('QCLB-Chat/public/')}
        if not frontend or frontend != packaged:
            raise ValueError('ZIP frontend file list does not match the workspace')

        archive.extractall(scratch)

    app = scratch / 'QCLB-Chat'
    for required in ['Start-Windows.cmd', 'public/index.html', 'public/sw.js', 'tools/demo.mjs',
                     'tools/backup.mjs', 'README.md', 'docs/CHAT-UPGRADE.md', 'package.json', 'server.js']:
        if not (app / required).is_file():
            raise ValueError('Missing ' + required)
    if any((app / path).exists() for path in ['data', '.git', 'node_modules', '.env']):
        raise ValueError('Unexpected runtime files')
    npm = shutil.which('npm')
    if not npm:
        raise RuntimeError('npm is required to test the extracted app')
    subprocess.run([npm, 'test'], cwd=app, check=True)
    print(f'Checked {len(seen)} paths and tested extracted ZIP, SHA-256 {digest}')
