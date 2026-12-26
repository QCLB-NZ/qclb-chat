package com.qclb.chat;

import java.net.URI;

/** Serve bundled code at the chat origin. Only API fetches go to the network. */
final class ShellPolicy {
    static final String ORIGIN = "https://chat.0720xxz.com";
    static final String HOME = ORIGIN + "/";
    static final String API = "@api";
    static final String BLOCK = "@block";

    static String route(String url, String method, boolean mainFrame) {
        final URI uri;
        try { uri = URI.create(url); }
        catch (IllegalArgumentException badUri) { return BLOCK; }
        if (!"https".equals(uri.getScheme()) || !"chat.0720xxz.com".equals(uri.getRawAuthority())) return BLOCK;
        String path = uri.getRawPath();
        if (path == null) return BLOCK;
        if (!mainFrame && path.matches("/api/[a-zA-Z0-9/_-]+")) return API;
        if (!"GET".equals(method) || uri.getRawQuery() != null) return BLOCK;
        if (path.equals("/") || path.equals("/index.html")) return "index.html";
        if (mainFrame || path.equals("/sw.js")) return BLOCK;
        if (!path.matches("/(?:vendor/)?[a-zA-Z0-9_-]+\\.(?:js|css|png|webmanifest)")) return BLOCK;
        return path.substring(1);
    }

    static boolean audioOnly(String page, String origin, String[] resources) {
        return HOME.equals(page) && (ORIGIN.equals(origin) || HOME.equals(origin))
                && resources != null && resources.length == 1
                && android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0]);
    }

    static String mime(String file) {
        if (file.endsWith(".js")) return "text/javascript";
        if (file.endsWith(".css")) return "text/css";
        if (file.endsWith(".png")) return "image/png";
        if (file.endsWith(".webmanifest")) return "application/manifest+json";
        return "text/html";
    }
}
