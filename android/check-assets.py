"""Verify that the APK contains the exact client reviewed in this commit."""
from pathlib import Path
from zipfile import ZipFile
import sys

public = Path(__file__).resolve().parents[1] / 'public'
with ZipFile(sys.argv[1]) as apk:
    expected = {f'assets/{p.relative_to(public).as_posix()}': p for p in public.rglob('*') if p.is_file()}
    for name, source in expected.items():
        if apk.read(name) != source.read_bytes():
            raise SystemExit('Packaged asset differs from source: ' + name)
    print(f'Checked {len(expected)} packaged frontend files')
