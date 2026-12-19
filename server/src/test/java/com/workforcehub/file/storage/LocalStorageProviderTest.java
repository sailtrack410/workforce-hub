package com.workforcehub.file.storage;

import com.workforcehub.common.exception.BizException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class LocalStorageProviderTest {

    @TempDir
    Path tempDir;

    @Test
    void putObjectCreatesParentDirectoriesAndCanBeReadBack() throws Exception {
        LocalStorageProvider provider = new LocalStorageProvider(tempDir.toString());
        byte[] content = {1, 2, 3, 4, 5};

        provider.putObject(LocalStorageProvider.DEFAULT_BUCKET, "2026/12/img/a.png.thumb.jpg", content, "image/jpeg");

        StorageObjectResource object = provider.loadObject(LocalStorageProvider.DEFAULT_BUCKET, "2026/12/img/a.png.thumb.jpg");
        assertArrayEquals(content, object.resource().getInputStream().readAllBytes());
        assertEquals(5L, object.size());
        assertTrue(Files.exists(tempDir.resolve("2026/12/img/a.png.thumb.jpg")));
    }

    @Test
    void putObjectRejectsPathOutsideRoot() {
        LocalStorageProvider provider = new LocalStorageProvider(tempDir.toString());

        assertThrows(BizException.class, () -> provider.putObject(
            LocalStorageProvider.DEFAULT_BUCKET, "../escape.jpg", new byte[] {1}, "image/jpeg"));
    }

    @Test
    void putObjectOverwritesSameKey() throws Exception {
        LocalStorageProvider provider = new LocalStorageProvider(tempDir.toString());
        provider.putObject(LocalStorageProvider.DEFAULT_BUCKET, "a.bin", new byte[] {1, 1}, "application/octet-stream");
        provider.putObject(LocalStorageProvider.DEFAULT_BUCKET, "a.bin", new byte[] {9}, "application/octet-stream");

        assertEquals(1L, provider.loadObject(LocalStorageProvider.DEFAULT_BUCKET, "a.bin").size());
    }
    @Test
    void confirmedMissingObjectHasExplicitType() {
        LocalStorageProvider provider = new LocalStorageProvider(tempDir.toString());
        StorageObjectMissingException error = assertThrows(StorageObjectMissingException.class,
            () -> provider.loadObject(LocalStorageProvider.DEFAULT_BUCKET, "not-present.png"));
        assertEquals(404, error.getHttpStatus().value());
    }
}
