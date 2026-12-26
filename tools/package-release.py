"""Create a deterministic web/Node distribution from an explicit list of tracked sources."""
from pathlib import Path
from subprocess import check_output
from zipfile import ZipFile, ZipInfo
import json
import re
import sys

root = Path(__file__).resolve().parents[1]
version = json.loads((root / 'package.json').read_text(encoding='utf-8'))['version']
if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
    raise ValueError('Invalid release version')
if f"versionName '{version}'" not in (root / 'android/app/build.gradle').read_text(encoding='utf-8'):
    raise ValueError('Check the Android version')
sources = ['public', 'server.js', 'tools/backup.mjs', 'tools/demo.mjs', 'Start-Windows.cmd',
           'package.json', 'README.md', 'docs', 'test', 'android/README.md', 'deploy']
names = check_output(['git', 'ls-files', '-z', '--', *sources], cwd=root).decode().strip('\0').split('\0')
if not set(sources) <= {name.split('/')[0] for name in names} | set(names):
    raise ValueError('Missing release files')
allowed = {'public':{'.js','.html','.png','.css','.webmanifest','.txt','.svg','.ico'},
           'docs':{'.md'}, 'test':{'.mjs','.py'}, 'deploy':{'.conf','.service'}}
for name in names:
    path = Path(name)
    if name not in sources and (path.suffix not in allowed.get(path.parts[0], set()) or
                                any(part.startswith('.') for part in path.parts)):
        raise ValueError('Review unexpected file in distribution sources: ' + name)
directory = Path(sys.argv[1]) if len(sys.argv) > 1 else root / 'dist'
directory.mkdir(exist_ok=True, parents=True)
with ZipFile(directory / f'QCLB-Chat-v{version}.zip', 'w') as archive:
    for name in sorted(names):
        path = root / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('Invalid release path')
        data = path.read_bytes()
        if name.endswith('.cmd'):
            data = data.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
        info = ZipInfo('QCLB-Chat/' + name)
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        archive.writestr(info, data)
print('Packaged', len(names), 'tracked web, server and test files')
