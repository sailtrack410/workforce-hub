package com.workforcehub.file.image;

import com.workforcehub.common.exception.BizException;
import com.workforcehub.file.repository.AttachmentRefRepository;
import com.workforcehub.file.repository.AttachmentRow;
import com.workforcehub.file.repository.FileObjectRepository;
import com.workforcehub.file.repository.ImageVariantRow;
import com.workforcehub.file.storage.StorageObjectResource;
import com.workforcehub.file.storage.StorageProvider;
import com.workforcehub.file.storage.StorageProviderRegistry;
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
import java.util.Random;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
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
            5L, "image/png", null, null, null, null);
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
            "image/png", "READY", "2026/12/a.png.thumb.png", "2026/12/a.png.preview.png", 200L);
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
    void skippedVariantFallsBackToOriginal() {
        stubAttachment();
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(rowWithStatus("SKIPPED"));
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
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(readyRow());
        when(storageProvider.loadObject("local", "2026/12/a.png.thumb.jpg"))
            .thenThrow(new BizException(404, "文件对象不存在"));
        when(storageProvider.loadObject("local", "2026/12/a.png"))
            .thenReturn(new StorageObjectResource(new ByteArrayResource(new byte[] {1, 2, 3}), 3L));

        ImageVariantService.DownloadObject object = service.loadForDownload(
            88L, "LOCAL", "local", "2026/12/a.png", "image/png", "THUMB");

        assertEquals(3L, object.size());
        assertEquals("image/png", object.mimeType());
    }

    private void stubAttachment() {
        when(attachmentRefRepository.getAttachmentOrThrow(88L)).thenReturn(new AttachmentRow(
            88L, FILE_OBJECT_ID, "PERSONAL_FILE", null, "a.png", "USER", 1L,
            null, null, null, 0, "image/png", 1_500_000L, "sha", "CLEAN"));
    }

    private static ImageVariantRow readyRow() {
        return new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L,
            "image/png", "READY", "2026/12/a.png.thumb.jpg", "2026/12/a.png.preview.jpg", 180_000L);
    }

    private void stubRow(ImageVariantRow first, ImageVariantRow afterUpdate) {
        // 加锁前、加锁后各读一次，写入后再读一次
        when(fileObjectRepository.findImageVariantById(FILE_OBJECT_ID)).thenReturn(first, first, afterUpdate);
    }

    private static ImageVariantRow pendingRow(String mimeType) {
        return new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L, mimeType,
            null, null, null, null);
    }

    private static ImageVariantRow rowWithStatus(String status) {
        return new ImageVariantRow(FILE_OBJECT_ID, "LOCAL", "local", "2026/12/a.png", 1_500_000L, "image/png",
            status, null, null, null);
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
