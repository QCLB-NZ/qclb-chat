"""Sign a reviewed release build locally. The Android SDK prompts for passwords."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

from apk_info import check_assets, compare, identity, inspect, InvalidPackage, read, sdk_tool


root = Path(__file__).resolve().parents[1]
unsigned_apk = root / 'android/app/build/outputs/apk/release/app-release-unsigned.apk'


def sign(args):
    pin = args.certificate.lower()
    if not re.fullmatch('[a-f0-9]{64}', pin):
        raise InvalidPackage('请提供要使用的签名证书 SHA-256')
    keystore = args.keystore.resolve(strict=True)
    if not keystore.is_file() or not args.alias:
        raise InvalidPackage('请检查签名文件与别名')
    version = json.loads((root / 'package.json').read_text(encoding='utf-8'))['version']
    dest = args.output.absolute()
    if dest.exists():
        raise InvalidPackage('输出目录已存在，请使用新目录')
    # Stage on the same filesystem. The original unsigned build is never changed.
    with TemporaryDirectory(prefix='.qclb-sign-', dir=dest.parent) as scratch:
        source = Path(scratch) / 'unsigned.apk'
        shutil.copyfile(unsigned_apk, source)
        info = identity(read('aapt', 'dump', 'badging', str(source)))
        if info['debuggable'] or info['package'] != 'com.qclb.chat' or info['versionName'] != version:
            raise InvalidPackage('请重新构建匹配当前版本的非调试 APK')
        assets = check_assets(source)
        if args.previous:
            problem = compare(inspect(args.previous), {**info, 'certificateSha256':pin})
            if problem:
                raise InvalidPackage(problem)
        result = Path(scratch) / f'QCLB-Chat-v{version}-android.apk'
        # Only the SDK reads the private key. No password arguments, logs or
        # long-lived credentials are passed to Gradle, CI or the web client.
        subprocess.run([sdk_tool('apksigner'), 'sign', '--ks', str(keystore),
                        '--ks-key-alias', args.alias, '--v4-signing-enabled', 'false',
                        '--out', str(result), str(source)], check=True)
        signed = inspect(result)
        if signed != {**info, 'certificateSha256':pin} or check_assets(result) != assets:
            raise InvalidPackage('签名或包内容与预期不一致，未生成交付目录')
        apk_hash = sha256(result.read_bytes()).hexdigest()
        report = {**signed, 'fileSha256':apk_hash, 'assets':assets}
        dest.mkdir(mode=0o700)
        (dest / 'APK-INFO.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
        (dest / 'SHA256SUMS').write_text(f'{apk_hash}  {result.name}\n', encoding='utf-8', newline='\n')
        result.rename(dest / result.name)
        return report


def main():
    parser = argparse.ArgumentParser(description='在本地签署已核对的 QCLB 非调试 APK')
    parser.add_argument('--keystore', type=Path, required=True)
    parser.add_argument('--alias', required=True)
    parser.add_argument('--certificate', required=True)
    parser.add_argument('--previous', type=Path, help='上一个已发布且受信任的非调试 APK')
    parser.add_argument('--output', type=Path, required=True, help='新建输出目录')
    try:
        print(json.dumps(sign(parser.parse_args()), indent=2))
    except (OSError, subprocess.SubprocessError, InvalidPackage) as error:
        print(str(error) if isinstance(error, InvalidPackage) else '签名未完成，请检查 SDK、构建产物、密钥和目录权限',
              file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
