package com.qclb.chat;

import java.util.Base64;
import org.junit.Test;
import static org.junit.Assert.*;

public class SaveBufferTest {
    @Test public void orderedBinaryFileAndCleanup() {
        byte[] part = new byte[48 * 1024];
        part[0] = (byte) 255;
        String encoded = Base64.getEncoder().encodeToString(part);
        SaveBuffer buffer = new SaveBuffer(part.length + 1);
        assertFalse(buffer.append(0, encoded));
        assertThrows(IllegalArgumentException.class, () -> buffer.append(0, encoded));
        assertThrows(IllegalStateException.class, buffer::complete);
        assertTrue(buffer.append(part.length, "AQ=="));
        assertEquals(-1, buffer.complete()[0]);
        assertEquals(1, buffer.complete()[part.length]);
        byte[] data = buffer.complete();
        buffer.clear();
        assertArrayEquals(new byte[part.length + 1], data);
    }

    @Test public void sizeAndEncoding() {
        assertThrows(IllegalArgumentException.class, () -> new SaveBuffer(-1));
        assertThrows(IllegalArgumentException.class, () -> new SaveBuffer(SaveBuffer.MAX_SIZE + 1));
        SaveBuffer buffer = new SaveBuffer(2);
        assertThrows(IllegalArgumentException.class, () -> buffer.append(0, "?"));
        assertThrows(IllegalArgumentException.class, () -> buffer.append(0, "AA=="));
        assertThrows(IllegalArgumentException.class, () -> buffer.append(0, "AAAA"));
        assertTrue(new SaveBuffer(0).append(0, ""));
    }

    @Test public void suggestedNameAndMimeAreConstrained() {
        assertEquals("qclb-file", SaveBuffer.filename(".."));
        assertEquals("_a_b_c_.txt", SaveBuffer.filename("../a\\b/c\u202e.txt"));
        assertEquals("qclb-key-me.json", SaveBuffer.filename("qclb-key-me.json"));
        String longName = SaveBuffer.filename("😀".repeat(70) + ".zip");
        assertEquals(60, longName.codePointCount(0, longName.length()));
        assertTrue(longName.endsWith(".zip"));
        assertEquals("application/json", SaveBuffer.mime("application/json"));
        assertEquals("application/octet-stream", SaveBuffer.mime("text/html"));
    }
}
