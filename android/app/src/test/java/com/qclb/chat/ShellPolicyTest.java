package com.qclb.chat;

import org.junit.Test;
import static org.junit.Assert.assertEquals;

public class ShellPolicyTest {
    @Test public void localDocumentsAndModules() {
        String root = ShellPolicy.HOME;
        assertEquals("index.html", ShellPolicy.route(root, "GET", true));
        assertEquals("qcrypto.js", ShellPolicy.route(root + "qcrypto.js", "GET", false));
        assertEquals("vendor/jsQR.js", ShellPolicy.route(root + "vendor/jsQR.js", "GET", false));
        assertEquals("text/javascript", ShellPolicy.mime("vendor/jsQR.js"));
        assertEquals(ShellPolicy.BLOCK, ShellPolicy.route(root + "sw.js", "GET", false));
        assertEquals(ShellPolicy.BLOCK, ShellPolicy.route(root + "app.js", "GET", true));
    }

    @Test public void onlyChatApiUsesNetwork() {
        String root = ShellPolicy.HOME;
        assertEquals(ShellPolicy.API, ShellPolicy.route(root + "api/messages?since=1", "GET", false));
        assertEquals(ShellPolicy.API, ShellPolicy.route(root + "api/files/upload?offset=0", "PUT", false));
        assertEquals(ShellPolicy.BLOCK, ShellPolicy.route(root + "api/config", "GET", true));
        assertEquals(ShellPolicy.BLOCK, ShellPolicy.route("http://chat.0720xxz.com/", "GET", true));
        assertEquals(ShellPolicy.BLOCK, ShellPolicy.route("https://example.org/api/config", "GET", false));
        assertEquals(ShellPolicy.BLOCK, ShellPolicy.route("file:///android_asset/index.html", "GET", true));
    }
}
