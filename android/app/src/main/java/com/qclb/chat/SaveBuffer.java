package com.qclb.chat;

import java.util.Arrays;
import java.util.Base64;

/** Bounded, ordered chunks. Only a complete document may be handed to a provider. */
final class SaveBuffer {
    static final int MAX_SIZE = 8 * 1024 * 1024;
    private static final int CHUNK = 48 * 1024;
    private final byte[] bytes;
    private int received;

    SaveBuffer(int size) {
        if (size < 0 || size > MAX_SIZE) throw new IllegalArgumentException();
        bytes = new byte[size];
    }

    static String filename(String input) {
        String safe = input.replaceAll("[\\p{Cc}\\p{Cf}/\\\\:*?\"<>|]", "_")
                .replaceFirst("^[. ]+", "").trim();
        if (safe.isEmpty()) return "qclb-file";
        int count = safe.codePointCount(0, safe.length());
        // Bound the suggested name in UTF-8 without splitting a surrogate pair.
        if (count > 60) safe = safe.substring(0, safe.offsetByCodePoints(0, 45))
                + "_" + safe.substring(safe.offsetByCodePoints(0, count - 14));
        return safe;
    }

    static String mime(String type) {
        if (type.matches("application/json|image/(png|jpeg|gif|webp)|audio/(webm|mp4|ogg|mpeg|wav)")) return type;
        return "application/octet-stream";
    }

    int offset() { return received; }

    static byte[] decode(String encoded, int remaining) {
        if (encoded.length() > 4 * CHUNK / 3) throw new IllegalArgumentException();
        byte[] part = Base64.getDecoder().decode(encoded);
        if (part.length != Math.min(CHUNK, remaining)) {
            Arrays.fill(part, (byte) 0);
            throw new IllegalArgumentException();
        }
        return part;
    }

    boolean append(int offset, String encoded) {
        if (offset != received) throw new IllegalArgumentException();
        byte[] part = decode(encoded, bytes.length - received);
        System.arraycopy(part, 0, bytes, received, part.length);
        received += part.length;
        Arrays.fill(part, (byte) 0);
        return received == bytes.length;
    }

    byte[] complete() {
        if (received != bytes.length) throw new IllegalStateException();
        return bytes;
    }

    void clear() { Arrays.fill(bytes, (byte) 0); }
}
