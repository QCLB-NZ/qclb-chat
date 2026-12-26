package com.qclb.chat;

import java.net.URI;

/** Scope Android's one-shot document grant to one selection in the bundled client. */
final class PickerPolicy {
    private PickerPolicy() {}

    static String mime(String[] types) {
        // Some document providers report JSON backups as plain text or octet-stream.
        // Both import and verification validate the actual file in the bundled client.
        if (types == null || types.length == 0) return "*/*";
        for (String value : types) {
            if (value == null) return "*/*";
            for (String type : value.split(",")) {
                if (!type.trim().startsWith("image/")) return "*/*";
            }
        }
        return "image/*";
    }

    static boolean accepts(String page, String uri, boolean document) {
        if (!document || !ShellPolicy.HOME.equals(page) || uri == null) return false;
        try {
            URI u = URI.create(uri);
            return "content".equals(u.getScheme()) && u.getRawAuthority() != null
                    && u.getRawUserInfo() == null && u.getRawFragment() == null
                    && u.getRawPath() != null && !u.getRawPath().isEmpty();
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }
}
