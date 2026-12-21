package com.workforcehub.file;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.workforcehub.file.image.ImageVariantService;
import com.workforcehub.file.service.FileCleanupDatabaseStageService;
import com.workforcehub.support.LocalIntegrationTestSupport;
import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.LocalDateTime;
import java.util.HexFormat;
import java.util.List;
import java.util.Random;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.cookie;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 图片缩略图与预览图：走真实的登录、上传、确认流程，落到真实的本地存储与测试数据库。
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("api")
class ModuleFileImageVariantIntegrationTest extends LocalIntegrationTestSupport {

    private static final ObjectMapper JSON = new ObjectMapper();

    @Autowired
    private MockMvc mockMvc;
    @Autowired
    private JdbcTemplate jdbcTemplate;
    @Autowired
    private ImageVariantService imageVariantService;
    @Autowired
    private FileCleanupDatabaseStageService cleanupDatabaseStageService;
    @Value("${workforce.file.local-root}")
    private String localRoot;

    @Test
    @DisplayName("上传图片后自动生成缩略图与预览图")
    void uploadedImageGetsThumbnailAndPreview() throws Exception {
        byte[] screenshot = screenshotLikeImage(3200, 2000);
        long fileObjectId = uploadImage(screenshot, "截图.png", "image/png");

        assertEquals("READY", awaitVariantStatus(fileObjectId));

        java.util.Map<String, Object> row = jdbcTemplate.queryForMap("""
            SELECT image_width, image_height, thumb_object_key, thumb_file_size,
                   preview_object_key, preview_file_size, object_key
            FROM sys_file_object WHERE id = ?
            """, fileObjectId);
        assertEquals(3200, ((Number) row.get("image_width")).intValue());
        assertEquals(2000, ((Number) row.get("image_height")).intValue());
        String objectKey = (String) row.get("object_key");
        assertEquals(objectKey + ".thumb.jpg", row.get("thumb_object_key"));
        assertEquals(objectKey + ".preview.jpg", row.get("preview_object_key"));

        BufferedImage thumbnail = readImage(objectKey + ".thumb.jpg");
        BufferedImage preview = readImage(objectKey + ".preview.jpg");
        assertEquals(240, thumbnail.getWidth());
        assertEquals(150, thumbnail.getHeight());
        assertEquals(1600, preview.getWidth());
        assertEquals(1000, preview.getHeight());
        long thumbnailBytes = ((Number) row.get("thumb_file_size")).longValue();
        long previewBytes = ((Number) row.get("preview_file_size")).longValue();
        assertEquals(Files.size(Path.of(localRoot).resolve(objectKey + ".thumb.jpg")), thumbnailBytes);
        assertEquals(Files.size(Path.of(localRoot).resolve(objectKey + ".preview.jpg")), previewBytes);
        assertTrue(thumbnailBytes * 20 < screenshot.length,
            "缩略图应远小于原图: " + thumbnailBytes + " / " + screenshot.length);
        assertTrue(previewBytes * 2 < screenshot.length,
            "预览图应明显小于原图: " + previewBytes + " / " + screenshot.length);
    }

    @Test
    @DisplayName("非图片文件不做任何处理")
    void nonImageIsLeftUntouched() throws Exception {
        byte[] content = "plain text".getBytes(StandardCharsets.UTF_8);
        long fileObjectId = uploadFile(content, "说明.txt", "text/plain");

        Thread.sleep(1500);

        assertEquals("NULL", jdbcTemplate.queryForObject(
            "SELECT COALESCE(image_variant_status, 'NULL') FROM sys_file_object WHERE id = ?", String.class, fileObjectId));
        assertEquals(0L, jdbcTemplate.queryForObject(
            "SELECT COUNT(*) FROM sys_file_object WHERE id = ? AND (thumb_object_key IS NOT NULL OR preview_object_key IS NOT NULL)",
            Long.class, fileObjectId));
    }

    @Test
    @DisplayName("历史上已上传的图片在首次取用时补生成")
    void legacyImageIsGeneratedOnFirstUse() throws Exception {
        byte[] screenshot = screenshotLikeImage(2400, 1600);
        String objectKey = "legacy/" + System.nanoTime() + "/old.png";
        Files.createDirectories(Path.of(localRoot).resolve(objectKey).getParent());
        Files.write(Path.of(localRoot).resolve(objectKey), screenshot);
        long fileObjectId = insertLegacyFileObject(objectKey, "image/png", screenshot.length);

        assertEquals("READY", imageVariantService.ensureVariants(fileObjectId).imageVariantStatus());

        assertEquals(objectKey + ".thumb.jpg", jdbcTemplate.queryForObject(
            "SELECT thumb_object_key FROM sys_file_object WHERE id = ?", String.class, fileObjectId));
        assertTrue(Files.exists(Path.of(localRoot).resolve(objectKey + ".thumb.jpg")));
    }

    @Test
    @DisplayName("文件对象被清理时缩略图与预览图一并进入清理任务")
    void cleanupCoversVariants() throws Exception {
        byte[] screenshot = screenshotLikeImage(2400, 1600);
        long fileObjectId = uploadImage(screenshot, "待清理.png", "image/png");
        assertEquals("READY", awaitVariantStatus(fileObjectId));
        jdbcTemplate.update("UPDATE sys_attachment_ref SET is_deleted = 1 WHERE file_object_id = ?", fileObjectId);
        jdbcTemplate.update("UPDATE sys_file_object SET cleanup_after = ? WHERE id = ?", LocalDateTime.now().minusMinutes(1), fileObjectId);
        String jobRunId = "image-variant-" + System.nanoTime();

        cleanupDatabaseStageService.markUnreferencedFileObjectsForDeletion(jobRunId, "UNREFERENCED_FILE_OBJECT", LocalDateTime.now());

        List<String> keys = jdbcTemplate.queryForList(
            "SELECT object_key FROM sys_file_cleanup_job_detail WHERE job_run_id = ?", String.class, jobRunId);
        String objectKey = jdbcTemplate.queryForObject(
            "SELECT object_key FROM sys_file_object WHERE id = ?", String.class, fileObjectId);
        assertEquals(3, keys.size());
        assertTrue(keys.contains(objectKey));
        assertTrue(keys.contains(objectKey + ".thumb.jpg"));
        assertTrue(keys.contains(objectKey + ".preview.jpg"));
    }


    @Test
    @DisplayName("缩略图档位下载返回缩略图（JPEG，体积远小于原图）")
    void thumbnailTicketDownloadsSmallJpeg() throws Exception {
        byte[] screenshot = screenshotLikeImage(3200, 2000);
        long fileObjectId = uploadImage(screenshot, "缩略图-截图.png", "image/png");
        assertEquals("READY", awaitVariantStatus(fileObjectId));
        long attachmentRefId = attachmentRefIdOf(fileObjectId);
        Cookie session = loginEmployee();

        String downloadUrl = createDownloadTicket(session, attachmentRefId, "INLINE", "THUMB");
        MvcResult download = mockMvc.perform(get(downloadUrl).cookie(session))
            .andExpect(status().isOk())
            .andReturn();

        assertEquals("image/jpeg", download.getResponse().getContentType());
        byte[] body = download.getResponse().getContentAsByteArray();
        BufferedImage thumbnail = ImageIO.read(new ByteArrayInputStream(body));
        assertEquals(240, thumbnail.getWidth());
        assertEquals(150, thumbnail.getHeight());
        assertTrue(body.length * 20 < screenshot.length,
            "缩略图应远小于原图: " + body.length + " / " + screenshot.length);
    }

    @Test
    @DisplayName("预览图档位下载返回预览图；缺省档位仍返回原图")
    void previewTicketDownloadsPreviewAndDefaultReturnsOriginal() throws Exception {
        byte[] screenshot = screenshotLikeImage(3200, 2000);
        long fileObjectId = uploadImage(screenshot, "预览图-截图.png", "image/png");
        assertEquals("READY", awaitVariantStatus(fileObjectId));
        long attachmentRefId = attachmentRefIdOf(fileObjectId);
        Cookie session = loginEmployee();

        String previewUrl = createDownloadTicket(session, attachmentRefId, "INLINE", "PREVIEW");
        MvcResult preview = mockMvc.perform(get(previewUrl).cookie(session))
            .andExpect(status().isOk())
            .andReturn();
        assertEquals("image/jpeg", preview.getResponse().getContentType());
        byte[] previewBody = preview.getResponse().getContentAsByteArray();
        BufferedImage image = ImageIO.read(new ByteArrayInputStream(previewBody));
        assertEquals(1600, image.getWidth());
        assertEquals(1000, image.getHeight());
        assertTrue(previewBody.length < screenshot.length / 2,
            "预览图应明显小于原图: " + previewBody.length + " / " + screenshot.length);

        String originalUrl = createDownloadTicket(session, attachmentRefId, "INLINE", null);
        MvcResult original = mockMvc.perform(get(originalUrl).cookie(session))
            .andExpect(status().isOk())
            .andReturn();
        assertEquals("image/png", original.getResponse().getContentType());
        assertArrayEquals(screenshot, original.getResponse().getContentAsByteArray());
    }

    @Test
    @DisplayName("头像确认跳过派生后，内联缩略图票一次返回原图，普通下载仍有大小限制")
    void skippedAvatarOnlyUsesOneInlineTicket() throws Exception {
        // 模拟当前解码器无法识别的历史头像，大小超过普通缩略图的回退上限。
        byte[] source = new byte[64 * 1024];
        new Random(1729).nextBytes(source);
        long fileId = uploadFile(source, "历史头像.webp", "image/webp", "USER_AVATAR");
        assertEquals("SKIPPED", awaitVariantStatus(fileId));
        long ref = attachmentRefIdOf(fileId);
        Cookie session = loginEmployee();
        String url = createDownloadTicket(session, ref, "INLINE", "THUMB");
        var response = mockMvc.perform(get(url).cookie(session)).andExpect(status().isOk())
            .andReturn().getResponse();
        assertEquals("ORIGINAL", response.getHeader("X-Workforce-Avatar-Variant"));
        assertEquals("image/webp", response.getContentType());
        assertArrayEquals(source, response.getContentAsByteArray());
        mockMvc.perform(get(url).cookie(session)).andExpect(status().isConflict());

        String regular = createDownloadTicket(session, ref, "SINGLE", "THUMB");
        mockMvc.perform(get(regular).cookie(session)).andExpect(status().isNotFound());
    }

    @Test
    @DisplayName("非图片文件请求图片档位时回退原图")
    void nonImageWithVariantFallsBackToOriginal() throws Exception {
        byte[] content = "plain text".getBytes(StandardCharsets.UTF_8);
        long fileObjectId = uploadFile(content, "说明-回退.txt", "text/plain");
        long attachmentRefId = attachmentRefIdOf(fileObjectId);
        Cookie session = loginEmployee();

        String downloadUrl = createDownloadTicket(session, attachmentRefId, "INLINE", "THUMB");
        MvcResult download = mockMvc.perform(get(downloadUrl).cookie(session))
            .andExpect(status().isOk())
            .andReturn();

        assertTrue(download.getResponse().getContentType().startsWith("text/plain"));
        assertArrayEquals(content, download.getResponse().getContentAsByteArray());
    }

    @Test
    @DisplayName("不支持的图片档位被拒绝")
    void invalidVariantIsRejected() throws Exception {
        byte[] content = "plain text".getBytes(StandardCharsets.UTF_8);
        long fileObjectId = uploadFile(content, "说明-非法档位.txt", "text/plain");
        long attachmentRefId = attachmentRefIdOf(fileObjectId);
        Cookie session = loginEmployee();

        mockMvc.perform(post("/api/employee/files/{attachmentRefId}/download-tickets", attachmentRefId)
                .cookie(session)
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                    {"downloadType": "INLINE", "imageVariant": "FULL"}
                    """))
            .andExpect(status().isBadRequest());
    }

    private long attachmentRefIdOf(long fileObjectId) {
        return jdbcTemplate.queryForObject(
            "SELECT id FROM sys_attachment_ref WHERE file_object_id = ? AND is_deleted = 0 LIMIT 1",
            Long.class, fileObjectId);
    }

    private String createDownloadTicket(Cookie session, long attachmentRefId, String downloadType,
                                        String imageVariant) throws Exception {
        String variantPart = imageVariant == null ? "" : ", \"imageVariant\": \"" + imageVariant + "\"";
        MvcResult result = mockMvc.perform(post("/api/employee/files/{attachmentRefId}/download-tickets", attachmentRefId)
                .cookie(session)
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                    {"downloadType": "%s"%s}
                    """.formatted(downloadType, variantPart)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(0))
            .andReturn();
        return JSON.readTree(result.getResponse().getContentAsString()).path("data").path("downloadUrl").asText();
    }

    private long uploadImage(byte[] content, String fileName, String mimeType) throws Exception {
        return uploadFile(content, fileName, mimeType);
    }

    /** 走完整的员工端流程：申请票据 → 写入本地存储 → 确认上传，返回文件对象 ID */
    private long uploadFile(byte[] content, String fileName, String mimeType) throws Exception {
        return uploadFile(content, fileName, mimeType, "PERSONAL_FILE");
    }

    private long uploadFile(byte[] content, String fileName, String mimeType, String ownerType) throws Exception {
        Cookie session = loginEmployee();
        seedDefaultQuotaPolicy();
        String sha256 = sha256(content);
        MvcResult ticketResult = mockMvc.perform(post("/api/employee/files/upload-tickets")
                .cookie(session)
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                    {
                      "ownerType": "%s",
                      "ownerId": null,
                      "fileName": "%s",
                      "mimeType": "%s",
                      "fileSize": %s,
                      "contentSha256": "%s",
                      "clientRequestId": "image-variant-%s"
                    }
                    """.formatted(ownerType, fileName, mimeType, content.length, sha256, System.nanoTime())))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(0))
            .andReturn();
        JsonNode ticket = JSON.readTree(ticketResult.getResponse().getContentAsString()).path("data");
        String objectKey = ticket.path("objectKey").asText();
        Path target = Path.of(ticket.path("uploadUrl").asText());
        Files.createDirectories(target.getParent());
        Files.write(target, content);

        MvcResult confirmResult = mockMvc.perform(post("/api/employee/files/confirm-upload")
                .cookie(session)
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                    {
                      "uploadTicketId": %s,
                      "objectKey": "%s",
                      "contentSha256": "%s",
                      "fileSize": %s,
                      "ownerType": "%s",
                      "displayName": "%s"
                    }
                    """.formatted(ticket.path("uploadTicketId").asText(), objectKey, sha256, content.length, ownerType, fileName)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(0))
            .andReturn();
        long attachmentRefId = JSON.readTree(confirmResult.getResponse().getContentAsString())
            .path("data").path("attachmentRefId").asLong();
        return jdbcTemplate.queryForObject(
            "SELECT file_object_id FROM sys_attachment_ref WHERE id = ?", Long.class, attachmentRefId);
    }

    private String awaitVariantStatus(long fileObjectId) throws InterruptedException {
        for (int i = 0; i < 100; i++) {
            String status = jdbcTemplate.queryForObject(
                "SELECT COALESCE(image_variant_status, 'NULL') FROM sys_file_object WHERE id = ?", String.class, fileObjectId);
            if (!"NULL".equals(status)) {
                return status;
            }
            Thread.sleep(100);
        }
        return "NULL";
    }

    private long insertLegacyFileObject(String objectKey, String mimeType, long fileSize) {
        long fileObjectId = System.nanoTime();
        jdbcTemplate.update("""
            INSERT INTO sys_file_object
                (id, storage_provider, bucket_name, object_key, file_name, file_ext,
                 mime_type, file_size, content_sha256, ref_count, upload_status, scan_status)
            VALUES (?, 'LOCAL', 'local', ?, 'old.png', 'png', ?, ?, ?, 0, 'UPLOADED', 'PENDING')
            """, fileObjectId, objectKey, mimeType, fileSize, sha256Hex(fileSize));
        return fileObjectId;
    }

    private BufferedImage readImage(String objectKey) throws IOException {
        return ImageIO.read(new ByteArrayInputStream(Files.readAllBytes(Path.of(localRoot).resolve(objectKey))));
    }

    private static String sha256Hex(long seed) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(Long.toString(seed).getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private void seedDefaultQuotaPolicy() {
        jdbcTemplate.update("""
            INSERT INTO sys_storage_quota_policy
                (id, policy_code, policy_name, scope_type, scope_id, quota_bytes,
                 cache_quota_bytes, warning_threshold, block_threshold, status)
            VALUES (?, 'USER_DEFAULT_10G', 'USER_DEFAULT_10G', 'USER_DEFAULT', NULL, ?, NULL, 0.8, 1.0, 'ENABLED')
            """, System.nanoTime(), 10L * 1024 * 1024 * 1024);
        jdbcTemplate.update("""
            INSERT INTO sys_storage_quota_policy
                (id, policy_code, policy_name, scope_type, scope_id, quota_bytes,
                 cache_quota_bytes, warning_threshold, block_threshold, status)
            VALUES (?, 'GLOBAL_400G', 'GLOBAL_400G', 'GLOBAL', NULL, ?, NULL, 0.8, 1.0, 'ENABLED')
            """, System.nanoTime(), 400L * 1024 * 1024 * 1024);
    }

    private Cookie loginEmployee() throws Exception {
        MvcResult result = mockMvc.perform(post("/api/employee/auth/login")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                    {
                      "loginName": "zhangsan.employee",
                      "password": "Employee@123456"
                    }
                    """))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(0))
            .andExpect(cookie().exists("SESSION"))
            .andReturn();
        return result.getResponse().getCookie("SESSION");
    }

    private static String sha256(byte[] content) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(content));
    }

    /** 带渐变和噪点的图片，体积接近真实截图 */
    private static byte[] screenshotLikeImage(int width, int height) throws IOException {
        BufferedImage image = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
        Random random = new Random(11);
        for (int x = 0; x < width; x++) {
            for (int y = 0; y < height; y++) {
                int r = (x * 255 / width + random.nextInt(60)) & 0xFF;
                int g = (y * 255 / height + random.nextInt(60)) & 0xFF;
                int b = 128 + random.nextInt(60);
                image.setRGB(x, y, (r << 16) | (g << 8) | b);
            }
        }
        Graphics2D graphics = image.createGraphics();
        graphics.setColor(Color.WHITE);
        for (int i = 0; i < 80; i++) {
            graphics.fillRect(random.nextInt(width), random.nextInt(height), random.nextInt(240), random.nextInt(40));
        }
        graphics.dispose();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(image, "png", out);
        return out.toByteArray();
    }
}
