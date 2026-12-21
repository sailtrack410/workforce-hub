package com.workforcehub.file.image;

import com.workforcehub.common.exception.BizException;
import com.workforcehub.file.repository.AttachmentRefRepository;
import com.workforcehub.file.repository.AttachmentRow;
import com.workforcehub.file.repository.FileObjectRepository;
import com.workforcehub.file.repository.ImageVariantRow;
import com.workforcehub.file.storage.StorageObjectMissingException;
import com.workforcehub.file.storage.StorageObjectResource;
import com.workforcehub.file.storage.StorageProvider;
import com.workforcehub.file.storage.StorageProviderRegistry;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.mockito.junit.jupiter.MockitoSettings;
import org.mockito.quality.Strictness;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.core.io.InputStreamResource;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.time.LocalDateTime;
import java.util.Random;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
@MockitoSettings(strictness = Strictness.LENIENT)
class ImageVariantServiceTest {

    private static final long FILE_OBJECT_ID = 9001L;

    @Mock
    private FileObjectRepository fileObjectRepository;
    @Mock
    private AttachmentRefRepository attachmentRefRepository;
    @Mock
    private StorageProviderRegistry storageProviderRegistry;
    @Mock
    private StorageProvider storageProvider;

    private ImageVariantService service;
    private ImageVariantProperties properties;

    @BeforeEach
    void setUp() {
        properties = new ImageVariantProperties();
        service = new ImageVariantService(fileObjectRepository, attachmentRefRepository, storageProviderRegistry,
            new ImageVariantGenerator(properties), properties);
        when(storageProviderRegistry.require("LOCAL")).thenReturn(storageProvider);
    }

    @AfterEach
    void stopExecutor() { service.shutdown(); }

    @Test
    void generatesThumbnailAndPreviewBesideOriginal() throws IOException {
        byte[] source = png(3200, 2000);
        stubRow(pendingRow("image/png"), rowWithStatus("READY"));
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(source), (long) source.length));

        service.ensureVariants(FILE_OBJECT_ID);

        ArgumentCaptor<String> keys = ArgumentCaptor.forClass(String.class);
        ArgumentCaptor<byte[]> contents = ArgumentCaptor.forClass(byte[].class);
        verify(storageProvider, org.mockito.Mockito.times(2)).putObject(eq("local"), keys.capture(), contents.capture(), anyString());
        assertEquals("2026/12/a.png.thumb.jpg", keys.getAllValues().get(0));
        assertEquals("2026/12/a.png.preview.jpg", keys.getAllValues().get(1));
        assertTrue(contents.getAllValues().get(0).length < source.length / 20);
        assertEquals(240, ImageIO.read(new java.io.ByteArrayInputStream(contents.getAllValues().get(0))).getWidth());
        verify(fileObjectRepository).saveImageVariants(
            eq(FILE_OBJECT_ID), eq(3200), eq(2000),
            eq("2026/12/a.png.thumb.jpg"), eq((long) contents.getAllValues().get(0).length),
            eq("2026/12/a.png.preview.jpg"), eq((long) contents.getAllValues().get(1).length));
    }

    @Test
    void skipsOversizeMetadataBeforeOpeningStorage() {
        properties.setMaxSourceBytes(8);
        stubRow(pendingRow("image/png"), rowWithStatus("SKIPPED"));

        assertEquals("SKIPPED", service.ensureVariants(FILE_OBJECT_ID).imageVariantStatus());

        verify(storageProvider, never()).loadObject(any(), any());
        verify(fileObjectRepository).markImageVariantStatus(FILE_OBJECT_ID, "SKIPPED");
    }

    @Test
    void readsAtMostOneByteOverLimitWhenStorageSizeIsUnreliable() throws IOException {
        properties.setMaxSourceBytes(8);
        ImageVariantRow pending = new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png",
            5L, "image/png", null, null, null, null, null);
        stubRow(pending, rowWithStatus("SKIPPED"));
        InputStream source = org.mockito.Mockito.mock(InputStream.class);
        when(source.readNBytes(9)).thenReturn(new byte[9]);
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new InputStreamResource(source), 5L));

        assertEquals("SKIPPED", service.ensureVariants(FILE_OBJECT_ID).imageVariantStatus());

        verify(source).readNBytes(9);
        verify(source).close();
        verify(source, never()).readAllBytes();
        verify(storageProvider, never()).putObject(any(), any(), any(), any());
    }

    @Test
    void nonImageIsNeverProcessed() {
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(pendingRow("application/pdf"));

        ImageVariantRow row = service.ensureVariants(FILE_OBJECT_ID);

        assertNull(row.imageVariantStatus(), "非图片不记录派生状态");
        verify(storageProvider, never()).putObject(any(), any(), any(), any());
        verify(storageProvider, never()).loadObject(any(), any());
        verify(fileObjectRepository, never()).markImageVariantStatus(any(), any());
    }

    @Test
    void storageFailureIsRecordedAndDoesNotPropagate() throws IOException {
        byte[] source = png(3200, 2000);
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID))
            .thenReturn(pendingRow("image/png"), pendingRow("image/png"), rowWithStatus("FAILED"));
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(source), (long) source.length));
        org.mockito.Mockito.doThrow(new BizException(500, "存储不可用"))
            .when(storageProvider).putObject(any(), any(), any(), any());

        ImageVariantRow row = service.ensureVariants(FILE_OBJECT_ID);

        assertNull(row, "生成失败时不向上抛出异常");
        verify(fileObjectRepository).markImageVariantStatus(FILE_OBJECT_ID, "FAILED");
    }

    @Test
    void databaseFailureWhileRecordingIsSwallowed() throws IOException {
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(pendingRow("image/png"));
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenThrow(new BizException(500, "存储不可用"));
        org.mockito.Mockito.doThrow(new BizException(500, "数据库不可用"))
            .when(fileObjectRepository).markImageVariantStatus(any(), any());

        assertNull(service.ensureVariants(FILE_OBJECT_ID));
    }

    @Test
    void processedFileIsNotGeneratedAgain() {
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(rowWithStatus("READY"));

        service.ensureVariants(FILE_OBJECT_ID);

        verify(storageProvider, never()).loadObject(any(), any());
        verify(fileObjectRepository, never()).markImageVariantStatus(any(), any());
    }

    @Test
    void missingFileObjectIsIgnored() {
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(null);

        assertNull(service.ensureVariants(FILE_OBJECT_ID));

        verify(storageProvider, never()).loadObject(any(), any());
    }


    @Test
    void normalizeDownloadVariantAcceptsOnlyThumbPreviewOrOriginal() {
        assertNull(ImageVariantService.normalizeDownloadVariant(null));
        assertNull(ImageVariantService.normalizeDownloadVariant(" "));
        assertNull(ImageVariantService.normalizeDownloadVariant("original"));
        assertEquals("THUMB", ImageVariantService.normalizeDownloadVariant("thumb"));
        assertEquals("PREVIEW", ImageVariantService.normalizeDownloadVariant(" PREVIEW "));
        BizException failure = org.junit.jupiter.api.Assertions.assertThrows(BizException.class,
            () -> ImageVariantService.normalizeDownloadVariant("FULL"));
        assertEquals(400, failure.getHttpStatus().value());
    }

    @Test
    void noVariantReturnsOriginalObject() {
        byte[] original = {1, 2, 3};
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(original), 3L));

        ImageVariantService.DownloadObject object = service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "image/png", null);

        assertEquals(3L, object.size());
        assertEquals("image/png", object.mimeType());
        verify(attachmentRefRepository, never()).getAttachmentOrThrow(any());
        verify(fileObjectRepository, never()).findImageVariantById(any());
    }

    @Test
    void thumbVariantReturnsSmallObjectWithJpegMime() {
        byte[] thumb = {9, 8, 7, 6};
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(readyRow());
        when(storageProvider.loadObject("local", "2026/12/a.png.thumb.jpg"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(thumb), 4L));

        ImageVariantService.DownloadObject object = service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "image/png", "THUMB");

        assertEquals(4L, object.size());
        assertEquals("image/jpeg", object.mimeType());
    }

    @Test
    void previewVariantReturnsPreviewObjectWithPngMime() {
        byte[] preview = {9, 8, 7, 6, 5};
        stubAttachment();
        ImageVariantRow row = new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L,
            "image/png", "READY", "2026/12/a.png.thumb.png", "2026/12/a.png.preview.png", 200L, null);
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(row);
        when(storageProvider.loadObject("local", "2026/12/a.png.preview.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(preview), 5L));

        ImageVariantService.DownloadObject object = service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "image/png", "PREVIEW");

        assertEquals(5L, object.size());
        assertEquals("image/png", object.mimeType());
    }

    @Test
    void nonImageFallsBackToOriginalEvenWhenVariantRequested() {
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(new byte[] {1}), 1L));

        ImageVariantService.DownloadObject object = service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "application/pdf", "THUMB");

        assertEquals("application/pdf", object.mimeType());
        verify(attachmentRefRepository, never()).getAttachmentOrThrow(any());
    }

    @Test
    void inlineAvatarPrefersReadyThumbAndDoesNotTreatFailureAsSkipped() {
        stubAvatar();
        ImageVariantRow ready = readyRow();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(ready, ready,
            new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 800_000L,
                "image/png", "FAILED", null, null, null, LocalDateTime.now()));
        when(storageProvider.loadObject("local", ready.thumbObjectKey()))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(new byte[] {1}), 1L))
            .thenThrow(new BizException(503, "暂不可用"));

        var thumb = avatarThumb("image/png");
        assertEquals("image/jpeg", thumb.mimeType());
        assertFalse(thumb.originalFallback());
        assertEquals(503, assertThrows(BizException.class,
            () -> avatarThumb("image/png")).getHttpStatus().value());
        assertEquals(404, assertThrows(BizException.class,
            () -> avatarThumb("image/png")).getHttpStatus().value());
        verify(storageProvider, never()).loadObject("local", ready.objectKey());
    }

    @Test
    void skippedAvatarOnlyExpandsInlineThumbnailLimitForSupportedImages() {
        stubAvatar();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(
            new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 800_000L,
                "image/png", "SKIPPED", null, null, null, null));
        assertVariantUnavailable();
        assertThrows(BizException.class, () -> avatarThumb("image/svg+xml"));
        assertThrows(BizException.class, () -> service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "image/png", "PREVIEW", true));
        stubAttachment();
        assertThrows(BizException.class, () -> avatarThumb("image/png"));
        verify(storageProvider, never()).loadObject(any(), any());
    }

    @Test
    void skippedAvatarChecksStoredLengthAndActualBytesAgainstUploadLimit() {
        stubAvatar();
        int limit = 5 * 1024 * 1024;
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(
            new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", (long) limit,
                "image/png", "SKIPPED", null, null, null, null));
        var bytes = new ByteArrayResource(new byte[limit]);
        when(storageProvider.loadObject("local", "2026/12/a.png")).thenReturn(
            new StorageObjectResource(bytes, (long) limit),
            new StorageObjectResource(bytes, limit + 1L),
            new StorageObjectResource(bytes, null),
            new StorageObjectResource(bytes, limit - 1L));
        var result = avatarThumb("image/png");
        assertTrue(result.originalFallback());
        assertEquals(limit, result.size());
        for (int i = 0; i < 3; i++) {
            assertEquals(404, assertThrows(BizException.class,
                () -> avatarThumb("image/png")).getHttpStatus().value());
        }
    }

    private ImageVariantService.DownloadObject avatarThumb(String mimeType) {
        return service.loadForDownload(88L, "LOCAL", "local", "2026/12/a.png", mimeType, "THUMB", true);
    }

    private void stubAvatar() {
        when(attachmentRefRepository.getAttachmentOrThrow(88L)).thenReturn(new AttachmentRow(
            88L, FILE_OBJECT_ID, "USER_AVATAR", null, "a.png", "USER", 1L,
            null, null, null, 0, "image/png", 800_000L, "sha", "CLEAN"));
    }

    @Test
    void skippedVariantFallsBackToOriginal() {
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(smallRow("SKIPPED", null));
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(new byte[] {1, 2}), 2L));

        ImageVariantService.DownloadObject object = service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "image/png", "THUMB");

        assertEquals(2L, object.size());
        assertEquals("image/png", object.mimeType());
    }

    @Test
    void failedVariantLoadFallsBackToOriginal() {
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(smallRow("READY", "2026/12/a.png.thumb.jpg"));
        when(storageProvider.loadObject("local", "2026/12/a.png.thumb.jpg"))
            .thenThrow(new BizException(404, "文件对象不存在"));
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(new byte[] {1, 2, 3}), 3L));

        ImageVariantService.DownloadObject object = service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "image/png", "THUMB");

        assertEquals(3L, object.size());
        assertEquals("image/png", object.mimeType());
    }

    @Test
    void thumbnailFallbackRejectsOversizedOrUnknownObjectDespiteSmallHistoricMetadata() throws IOException {
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(smallRow("SKIPPED", null));
        InputStream oversized = org.mockito.Mockito.mock(InputStream.class);
        InputStream unknown = org.mockito.Mockito.mock(InputStream.class);
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new InputStreamResource(oversized), 90_000L),
                        new StorageObjectResource(new InputStreamResource(unknown), null));

        assertVariantUnavailable();
        assertVariantUnavailable();

        verify(oversized).close();
        verify(unknown).close();
        verify(oversized, never()).readNBytes(org.mockito.ArgumentMatchers.anyInt());
        verify(unknown, never()).readNBytes(org.mockito.ArgumentMatchers.anyInt());
    }

    @Test
    void thumbnailFallbackDoesNotStreamMoreBytesThanObjectMetadataClaims() throws IOException {
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(smallRow("SKIPPED", null));
        InputStream source = org.mockito.Mockito.mock(InputStream.class);
        when(source.readNBytes(4)).thenReturn(new byte[4]);
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new InputStreamResource(source), 3L));

        assertVariantUnavailable();

        verify(source).readNBytes(4);
        verify(source).close();
        verify(source, never()).readAllBytes();
    }

    @Test
    void explicitlyMissingReadyVariantIsRepairedOnlyOnceAndOutsideRequest() throws Exception {
        stubAttachment();
        ImageVariantRow ready = readyRow();
        var state = new java.util.concurrent.atomic.AtomicReference<>(ready);
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenAnswer(call -> state.get());
        when(storageProvider.loadObject("local", ready.thumbObjectKey())).thenThrow(new StorageObjectMissingException());
        CountDownLatch rebuilding = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        when(fileObjectRepository.markReadyVariantMissing(ready, true, ready.thumbObjectKey())).thenAnswer(call -> {
            rebuilding.countDown();
            assertTrue(release.await(3, TimeUnit.SECONDS));
            state.set(new ImageVariantRow(ready.id(), ready.storageProvider(), ready.bucketName(), ready.objectKey(),
                ready.fileSize(), ready.mimeType(), "FAILED", ready.thumbObjectKey(), ready.previewObjectKey(),
                ready.previewFileSize(), LocalDateTime.now()));
            return true;
        });
        byte[] source = png(3200, 2000);
        when(storageProvider.loadObject("local", ready.objectKey()))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(source), (long) source.length));

        try {
            assertVariantUnavailable();
            assertTrue(rebuilding.await(2, TimeUnit.SECONDS));
            for (int i = 0; i < 3; i++) assertVariantUnavailable();
            verify(storageProvider, never()).loadObject("local", ready.objectKey());
        } finally {
            release.countDown();
        }
        verify(fileObjectRepository, org.mockito.Mockito.timeout(3500)).saveImageVariants(
            eq(FILE_OBJECT_ID), eq(3200), eq(2000), eq(ready.thumbObjectKey()), anyLong(),
            eq(ready.previewObjectKey()), any());
        verify(fileObjectRepository).markReadyVariantMissing(ready, true, ready.thumbObjectKey());
    }

    @Test
    void temporaryStorageFailureDoesNotInvalidateReadyVariant() {
        stubAttachment();
        ImageVariantRow ready = readyRow();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(ready);
        when(storageProvider.loadObject("local", ready.thumbObjectKey())).thenThrow(new BizException(503, "暂不可用"));

        BizException error = org.junit.jupiter.api.Assertions.assertThrows(BizException.class, () ->
            service.loadForDownload(88L, "LOCAL", "local", "2026/12/a.png", "image/png", "THUMB"));
        var response = new com.workforcehub.common.exception.GlobalExceptionHandler().handleBizException(error);
        assertEquals(503, response.getStatusCode().value());
        assertEquals(100503, response.getBody().getCode());

        verify(fileObjectRepository, org.mockito.Mockito.after(100).never()).markReadyVariantMissing(any(), eq(true), any());
        verify(storageProvider, never()).loadObject("local", ready.objectKey());
    }

    @Test
    void historicLargeImageDoesNotBlockDownloadOrFallbackToOriginal() throws Exception {
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(pendingRow("image/png"));
        CountDownLatch started = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        when(storageProvider.loadObject("local", "2026/12/a.png")).thenAnswer(call -> {
            started.countDown();
            assertTrue(release.await(3, TimeUnit.SECONDS));
            return new StorageObjectResource(new ByteArrayResource(new byte[] {1}), 1L);
        });

        try {
            assertVariantUnavailable();
            assertTrue(started.await(2, TimeUnit.SECONDS));
            for (int i = 0; i < 4; i++) assertVariantUnavailable();
        } finally {
            release.countDown();
        }
        verify(storageProvider, org.mockito.Mockito.after(200).times(1)).loadObject("local", "2026/12/a.png");
    }

    @Test
    void failedImageIsNotRetriedDuringCooldown() {
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(
            new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L,
                "image/png", "FAILED", null, null, null, LocalDateTime.now()));

        assertVariantUnavailable();

        verify(storageProvider, org.mockito.Mockito.after(100).never()).loadObject(any(), any());
    }

    private void assertVariantUnavailable() {
        BizException error = org.junit.jupiter.api.Assertions.assertThrows(BizException.class, () ->
            service.loadForDownload(88L, "LOCAL", "local", "2026/12/a.png", "image/png", "THUMB"));
        assertEquals(404, error.getHttpStatus().value());
    }

    private static ImageVariantRow smallRow(String status, String thumb) {
        return new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 3L,
            "image/png", status, thumb, null, null, null);
    }

    private void stubAttachment() {
        when(attachmentRefRepository.getAttachmentOrThrow(88L)).thenReturn(new AttachmentRow(
            88L, FILE_OBJECT_ID, "PERSONAL_FILE", null, "a.png", "USER", 1L,
            null, null, null, 0, "image/png", 1_500_000L, "sha", "CLEAN"));
    }

    private static ImageVariantRow readyRow() {
        return new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L,
            "image/png", "READY", "2026/12/a.png.thumb.jpg", "2026/12/a.png.preview.jpg", 180_000L, null);
    }

    private void stubRow(ImageVariantRow first, ImageVariantRow afterUpdate) {
        // 加锁前、加锁后各读一次，写入后再读一次
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(first, first, afterUpdate);
    }

    private static ImageVariantRow pendingRow(String mimeType) {
        return new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L, mimeType,
            null, null, null, null, null);
    }

    private static ImageVariantRow rowWithStatus(String status) {
        return new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L, "image/png",
            status, null, null, null, null);
    }

    private static byte[] png(int width, int height) throws IOException {
        BufferedImage image = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
        Random random = new Random(7);
        for (int x = 0; x < width; x++) {
            for (int y = 0; y < height; y++) {
                int r = (x * 255 / width + random.nextInt(40)) & 0xFF;
                int g = (y * 255 / height + random.nextInt(40)) & 0xFF;
                int b = 120 + random.nextInt(40);
                image.setRGB(x, y, (r << 16) | (g << 8) | b);
            }
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(image, "png", out);
        return out.toByteArray();
    }
}
