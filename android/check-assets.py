"""Verify that the APK contains the exact client reviewed in this commit."""
import sys
from apk_info import check_assets, InvalidPackage

try:
    print(f'Checked {check_assets(sys.argv[1])} packaged frontend files')
except InvalidPackage as error:
    raise SystemExit(str(error))
