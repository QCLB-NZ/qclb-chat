"""Offline QCLB APK verification using the Android SDK. No device or key access."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from zipfile import BadZipFile, ZipFile


class InvalidPackage(ValueError):
    pass


def sdk_tool(name):
    home = os.getenv('ANDROID_HOME') or os.getenv('ANDROID_SDK_ROOT')
    if not home:
        raise InvalidPackage('请设置 ANDROID_HOME 或 ANDROID_SDK_ROOT')
    suffix = ('.bat' if name == 'apksigner' else '.exe') if os.name == 'nt' else ''
    exe = Path(home) / 'build-tools' / '35.0.0' / (name + suffix)
    if not exe.is_file():
        raise InvalidPackage('未找到 Android Build Tools 35.0.0 的 ' + name)
    return str(exe)


def read(tool, *args):
    proc = subprocess.run([sdk_tool(tool), *args], capture_output=True, timeout=60, check=False)
    if proc.returncode:
        raise InvalidPackage(tool + ' 无法验证安装包')
    return proc.stdout.decode('utf-8', errors='replace')


def identity(badging):
    lines = badging.splitlines()
    packages = [line for line in lines if line.startswith('package:')]
    minimums = [line for line in lines if line.startswith('sdkVersion:')]
    if len(packages) != 1 or len(minimums) != 1:
        raise InvalidPackage('无法确认唯一包名和最低系统要求')
    package = re.match(r"package: name='([\w.]+)' versionCode='(\d+)' versionName='([\w.+-]+)'(?=\s|$)", packages[0])
    minimum = re.fullmatch(r"sdkVersion:'(\d+)'\s*", minimums[0])
    if not package or not minimum:
        raise InvalidPackage('无法确认包名、版本或最低系统要求')
    if re.search(r'\ssplit=', packages[0]):
        raise InvalidPackage('请提供独立 APK，分包文件无法单独验证升级')
    name, code, version = package.groups()
    debug = 'application-debuggable' in lines
    if name not in ('com.qclb.chat', 'com.qclb.chat.debug') or debug != name.endswith('.debug'):
        raise InvalidPackage('包名或调试属性不符合 QCLB 构建配置')
    return {'package':name, 'versionCode':int(code), 'versionName':version,
            'minSdk':int(minimum.group(1)), 'debuggable':debug}


def metadata(badging, certs):
    # Count digest records before validating their values, including truncated ones.
    digests = re.findall(r'^Signer #\d+ certificate SHA-256 digest:(.*)$', certs, re.M)
    signers = set(re.findall(r'^Signer #(\d+)\b', certs, re.M))
    if signers != {'1'} or len(digests) != 1 or not re.fullmatch(r'[a-fA-F0-9]{64}', digests[0].strip()):
        raise InvalidPackage('无法确认唯一签名证书')
    return {**identity(badging), 'certificateSha256':digests[0].strip().lower()}


def check_assets(apk):
    public = Path(__file__).resolve().parents[1] / 'public'
    expected = {f'assets/{p.relative_to(public).as_posix()}':p for p in public.rglob('*') if p.is_file()}
    try:
        with ZipFile(apk) as archive:
            names = archive.namelist()
            if not expected or len(names) != len(set(names)) or \
                    set(n for n in names if n.startswith('assets/')) != set(expected):
                raise InvalidPackage('安装包的前端文件清单与工作区不符')
            for name, source in expected.items():
                if source.is_symlink() or archive.read(name) != source.read_bytes():
                    raise InvalidPackage('安装包中的文件与源码不符 ' + name)
    except BadZipFile as error:
        raise InvalidPackage('无效的 APK 压缩文件') from error
    return len(expected)


def inspect(apk):
    path = Path(apk).resolve(strict=True)
    certs = read('apksigner', 'verify', '--print-certs', str(path))
    return metadata(read('aapt', 'dump', 'badging', str(path)), certs)


def compare(previous, candidate):
    if previous['package'] != candidate['package']:
        return '包名不同，只能并行安装。应用数据和本机身份不会自动迁移'
    if previous['certificateSha256'] != candidate['certificateSha256']:
        return '签名证书不同，不能确认覆盖升级。请先导出并验证密钥，不要直接卸载'
    if candidate['versionCode'] <= previous['versionCode']:
        return '新版本的 versionCode 必须递增'
    if candidate['minSdk'] > previous['minSdk']:
        return '最低系统版本已提高，请单独核对旧设备'
    return None


def main():
    parser = argparse.ArgumentParser(description='离线核对 QCLB 安装包的签名和升级条件')
    parser.add_argument('apk', type=Path)
    parser.add_argument('--previous', type=Path, help='先前安装的 APK')
    parser.add_argument('--kind', choices=['debug', 'release'])
    parser.add_argument('--certificate', help='由维护者另行确认的签名证书 SHA-256')
    args = parser.parse_args()
    try:
        current = inspect(args.apk)
        if args.kind and current['debuggable'] != (args.kind == 'debug'):
            raise InvalidPackage('安装包类型与预期不符')
        if args.certificate is not None and current['certificateSha256'] != args.certificate.lower():
            raise InvalidPackage('安装包签名与预期证书不一致')
        result = {'candidate':current}
        problem = None
        if args.previous:
            old = inspect(args.previous)
            result['previous'] = old
            problem = compare(old, current)
            result['upgrade'] = problem or '包名和证书相同，版本递增。仍需在目标设备验证'
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2 if problem else 0
    except (OSError, subprocess.SubprocessError, InvalidPackage) as error:
        print(str(error) if isinstance(error, InvalidPackage) else '无法读取安装包或运行 Android SDK', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
