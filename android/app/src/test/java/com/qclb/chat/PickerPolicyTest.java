package com.qclb.chat;

import org.junit.Test;
import static org.junit.Assert.*;

public class PickerPolicyTest {
    @Test public void showImagesForQrButAllowDifferentBackupProviders() {
        assertEquals("image/*", PickerPolicy.mime(new String[]{"image/*"}));
        assertEquals("image/*", PickerPolicy.mime(new String[]{"image/png,image/jpeg", "image/webp"}));
        assertEquals("*/*", PickerPolicy.mime(new String[]{}));
        assertEquals("*/*", PickerPolicy.mime(new String[]{".json", "application/json"}));
        assertEquals("*/*", PickerPolicy.mime(new String[]{"image/png,text/plain"}));
    }

    @Test public void requireDocumentAndOriginalPage() {
        String url = "content://provider.files/document/primary%3Abackup.json";
        assertTrue(PickerPolicy.accepts(ShellPolicy.HOME, url, true));
        assertFalse(PickerPolicy.accepts(ShellPolicy.HOME, url, false));
        assertFalse(PickerPolicy.accepts("https://other.example/", url, true));
        assertFalse(PickerPolicy.accepts(null, url, true));
        for (String invalid : new String[]{null, "", "file:///tmp/a", "https://example.com/a",
                "content:///no-authority", "content://user@provider/doc", "content://invalid/%zz"}) {
            assertFalse(PickerPolicy.accepts(ShellPolicy.HOME, invalid, true));
        }
    }
}
