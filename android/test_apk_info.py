import unittest
from unittest.mock import patch

from apk_info import compare, inspect, InvalidPackage, metadata


class UpgradeChecks(unittest.TestCase):
    package = ("package: name='com.qclb.chat.debug' versionCode='2' versionName='0.3.0-debug'\n"
               "sdkVersion:'26'\napplication-debuggable\n")
    certs = 'Signer #1 certificate SHA-256 digest: ' + 'a' * 64 + '\n'

    def test_matching_package_requires_increasing_version(self):
        current = metadata(self.package, self.certs)
        old = {**current, 'versionCode':1}
        self.assertIsNone(compare(old, current))
        self.assertIn('递增', compare(current, current))
        self.assertIn('递增', compare(current, old))
        self.assertIn('系统', compare(old, {**current, 'minSdk':27}))
        self.assertIn('签名', compare(old, {**current, 'certificateSha256':'b'*64}))
        self.assertIn('并行', compare(old, {**current, 'package':'com.qclb.chat'}))

    def test_metadata_rejects_wrong_or_ambiguous_input(self):
        for invalid in ('', self.package.replace('com.qclb.chat', 'org.example'),
                        self.package.replace('application-debuggable', ''),
                        self.package.replace('sdkVersion:', 'sdkName:')):
            with self.assertRaises(InvalidPackage):
                metadata(invalid, self.certs)
        for text in (self.certs[:50], self.certs + self.certs.replace('#1', '#2')):
            with self.assertRaises(InvalidPackage):
                metadata(self.package, text)
        release = self.package.replace('.debug', '').replace('-debug', '').replace('application-debuggable', '')
        self.assertFalse(metadata(release, self.certs)['debuggable'])

    def test_require_one_standalone_package_and_sdk_record(self):
        extra = " platformBuildVersionName='15' compileSdkVersion='35'"
        package = self.package.replace("debug'\n", "debug'" + extra + "\n")
        self.assertEqual(metadata(package, self.certs)['minSdk'], 26)
        for badging in (package + "sdkVersion:'28'\n",
                        package + "package: name='com.qclb.chat'\n",
                        package.replace(extra, extra + " split='config.en'"),
                        package.replace("sdkVersion:'26'", "sdkVersion:'26'broken")):
            with self.subTest(badging=badging), self.assertRaises(InvalidPackage):
                metadata(badging, self.certs)

    def test_incomplete_second_certificate_is_not_single_signer(self):
        truncated = self.certs.replace('#1', '#2')[:50]
        for extra in (truncated, 'Signer #2 certificate DN: test', ''):
            certs = self.certs + extra if extra else self.certs.replace('#1', '#2')
            with self.subTest(extra=extra), self.assertRaises(InvalidPackage):
                metadata(self.package, certs)

    def test_windows_sdk_output(self):
        certs = 'Signer #1 certificate DN: test\r\n' + self.certs.replace('\n', '\r\n')
        info = metadata(self.package.replace('\n', '\r\n'), certs)
        self.assertTrue(info['debuggable'])
        self.assertEqual(info['versionCode'], 2)

    def test_failed_signature_is_terminal(self):
        with patch('apk_info.read', side_effect=InvalidPackage('invalid signature')) as tool:
            with self.assertRaises(InvalidPackage):
                inspect(__file__)
            self.assertEqual(tool.call_count, 1)
            self.assertEqual(tool.call_args.args[:2], ('apksigner', 'verify'))


if __name__ == '__main__':
    unittest.main()
