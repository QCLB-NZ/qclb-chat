package com.qclb.chat;

import java.io.Closeable;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Arrays;

/**
 * Runs on a serial worker. Small documents (including encrypted key backups)
 * are buffered until complete. Larger files have already passed authentication
 * in the WebView and are streamed to the one selected document, never to cache.
 */
final class DocumentWriter implements Closeable {
    static final int LIMIT = 64 * 1024 * 1024;
    interface Target { OutputStream open() throws IOException; }

    private final int size;
    private final Target target;
    private final SaveBuffer buffer;
    private OutputStream stream;
    private int received;
    private boolean closed;

    DocumentWriter(int size, Target target) {
        if (size < 0 || size > LIMIT) throw new IllegalArgumentException();
        this.size = size;
        this.target = target;
        this.buffer = size <= SaveBuffer.MAX_SIZE ? new SaveBuffer(size) : null;
    }

    private OutputStream output() throws IOException {
        if (stream == null) stream = target.open();
        if (stream == null) throw new IOException();
        return stream;
    }

    int offset() { return received; }

    boolean append(int offset, String encoded) throws IOException {
        if (closed || received != offset) throw new IllegalArgumentException();
        if (buffer != null) {
            boolean complete = buffer.append(offset, encoded);
            received = buffer.offset();
            if (!complete) return false;
            output().write(buffer.complete());
        } else {
            byte[] part = SaveBuffer.decode(encoded, size - received);
            try {
                output().write(part);
                received += part.length;
            } finally {
                Arrays.fill(part, (byte) 0);
            }
            if (received != size) return false;
        }
        // Some providers report failure only when the stream is closed.
        close();
        return true;
    }

    @Override public void close() throws IOException {
        if (closed) return;
        closed = true;
        try {
            if (stream != null) stream.close();
        } finally {
            if (buffer != null) buffer.clear();
        }
    }
}
