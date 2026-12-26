package com.qclb.chat;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Arrays;
import java.util.Base64;
import org.junit.Test;
import static org.junit.Assert.*;

public class DocumentWriterTest {
    private static final int CHUNK = 48 * 1024;

    static class Sink extends OutputStream {
        int count;
        int closes;
        @Override public void write(int b) { fail("a bulk write was expected"); }
        @Override public void write(byte[] data, int start, int length) {
            assertTrue(length <= CHUNK);
            if (data[start] != (byte) (count % 251)) fail("wrong first byte");
            if (data[start + length - 1] != (byte) ((count + length - 1) % 251)) fail("wrong last byte");
            count += length;
        }
        @Override public void close() throws IOException { closes++; }
    }

    private static String next(int offset, int size) {
        byte[] raw = new byte[Math.min(size - offset, CHUNK)];
        for (int i = 0; i < raw.length; i++) raw[i] = (byte) ((offset + i) % 251);
        return Base64.getEncoder().encodeToString(raw);
    }

    @Test public void maximumSizeUsesBoundedWritesAndClosesOnce() throws IOException {
        int size = DocumentWriter.LIMIT;
        Sink sink = new Sink();
        try (DocumentWriter writer = new DocumentWriter(size, () -> sink)) {
            while (writer.offset() < size) {
                int offset = writer.offset();
                assertEquals(offset + CHUNK >= size, writer.append(offset, next(offset, size)));
                assertEquals(Math.min(offset + CHUNK, size), sink.count);
                assertEquals(sink.count, writer.offset());
            }
            assertEquals(1, sink.closes);
            assertThrows(IllegalArgumentException.class, () -> writer.append(size, ""));
        }
        assertEquals(1, sink.closes);
        assertThrows(IllegalArgumentException.class, () -> new DocumentWriter(size + 1, () -> sink));
        assertThrows(IllegalArgumentException.class, () -> new DocumentWriter(-1, () -> sink));
    }

    @Test public void smallBackupsDoNotStartWritingUntilComplete() throws IOException {
        ByteArrayOutputStream sink = new ByteArrayOutputStream();
        byte[] first = new byte[CHUNK];
        Arrays.fill(first, (byte) 29);
        try (DocumentWriter writer = new DocumentWriter(CHUNK + 1, () -> sink)) {
            assertFalse(writer.append(0, Base64.getEncoder().encodeToString(first)));
            assertEquals(0, sink.size());
            assertTrue(writer.append(CHUNK, "Bw=="));
        }
        byte[] expected = Arrays.copyOf(first, CHUNK + 1);
        expected[CHUNK] = 7;
        assertArrayEquals(expected, sink.toByteArray());
    }

    @Test public void invalidChunkAndCancelDoNotAdvanceOrReopenDestination() throws IOException {
        Sink sink = new Sink();
        int size = SaveBuffer.MAX_SIZE + 1;
        DocumentWriter writer = new DocumentWriter(size, () -> sink);
        assertThrows(IllegalArgumentException.class, () -> writer.append(0, "BA=="));
        assertFalse(writer.append(0, next(0, size)));
        assertThrows(IllegalArgumentException.class, () -> writer.append(0, next(0, size)));
        writer.close();
        assertThrows(IllegalArgumentException.class, () -> writer.append(CHUNK, next(CHUNK, size)));
        assertEquals(CHUNK, sink.count);
        assertEquals(1, sink.closes);
    }

    @Test public void neverAcknowledgeFailedOpenWriteOrClose() throws IOException {
        try (DocumentWriter writer = new DocumentWriter(1, () -> null)) {
            assertThrows(IOException.class, () -> writer.append(0, "AA=="));
        }
        OutputStream blocked = new OutputStream() {
            @Override public void write(int b) throws IOException { throw new IOException(); }
        };
        try (DocumentWriter writer = new DocumentWriter(DocumentWriter.LIMIT, () -> blocked)) {
            assertThrows(IOException.class, () -> writer.append(0, next(0, CHUNK)));
            assertEquals(0, writer.offset());
        }
        Sink sink = new Sink() {
            @Override public void close() throws IOException { super.close(); throw new IOException(); }
        };
        try (DocumentWriter writer = new DocumentWriter(1, () -> sink)) {
            assertThrows(IOException.class, () -> writer.append(0, "AA=="));
        }
        assertEquals(1, sink.closes);
    }
}
