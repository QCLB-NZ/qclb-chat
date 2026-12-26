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

    def test_failed_signature_is_terminal(self):
        with patch('apk_info.read', side_effect=InvalidPackage('invalid signature')) as tool:
            with self.assertRaises(InvalidPackage):
                inspect(__file__)
            self.assertEqual(tool.call_count, 1)
            self.assertEqual(tool.call_args.args[:2], ('apksigner', 'verify'))


if __name__ == '__main__':
    unittest.main()
