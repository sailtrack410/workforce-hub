package com.workforcehub.file.image;

import com.workforcehub.common.exception.BizException;
import com.workforcehub.file.repository.AttachmentRefRepository;
import com.workforcehub.file.repository.FileObjectRepository;
import com.workforcehub.file.repository.ImageVariantRow;
import com.workforcehub.file.storage.StorageObjectMissingException;
import com.workforcehub.file.storage.StorageObjectResource;
import com.workforcehub.file.storage.StorageProvider;
import com.workforcehub.file.storage.StorageProviderRegistry;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

import java.io.IOException;
import java.io.InputStream;
import java.time.LocalDateTime;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;

/**
 * 图片派生版本服务：为图片类型的文件对象生成缩略图与预览图，并写入与原图相同的存储位置。
 * <p>
 * 生成过程不放进数据库事务：读写对象存储耗时不确定，事务只由单条 UPDATE 构成。
 * 生成失败只记录状态；下载失败时，仅在原图体积适合当前档位时回退。
 */
@Service
public class ImageVariantService {

    private static final Logger log = LoggerFactory.getLogger(ImageVariantService.class);

    /** 下载票据上的图片档位：缩略图 / 预览图 */
    public static final String VARIANT_THUMB = "THUMB";
    public static final String VARIANT_PREVIEW = "PREVIEW";

    private static final String STATUS_SKIPPED = "SKIPPED";
    private static final String STATUS_FAILED = "FAILED";
    private static final String THUMB_SUFFIX = ".thumb.";
    private static final String PREVIEW_SUFFIX = ".preview.";
    private static final String MIME_JPEG = "image/jpeg";
    private static final String MIME_PNG = "image/png";
    private static final Set<String> AVATAR_TYPES = Set.of(MIME_JPEG, MIME_PNG, "image/webp");
    private static final long MAX_AVATAR_BYTES = 5L * 1024 * 1024;

    private final FileObjectRepository fileObjectRepository;
    private final AttachmentRefRepository attachmentRefRepository;
    private final StorageProviderRegistry storageProviderRegistry;
    private final ImageVariantGenerator generator;
    private final ImageVariantProperties properties;

    // 解码图片比较占用内存，同一时刻只处理一张，适配小规格服务器
    private final ReentrantLock lock = new ReentrantLock();
    private final Set<Long> pending = ConcurrentHashMap.newKeySet();
    private final ExecutorService executor = new ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(128), runnable -> {
        Thread thread = new Thread(runnable, "image-variant-generator");
        thread.setDaemon(true);
        return thread;
    });

    public ImageVariantService(FileObjectRepository fileObjectRepository,
                               AttachmentRefRepository attachmentRefRepository,
                               StorageProviderRegistry storageProviderRegistry,
                               ImageVariantGenerator generator,
                               ImageVariantProperties properties) {
        this.fileObjectRepository = fileObjectRepository;
        this.attachmentRefRepository = attachmentRefRepository;
        this.storageProviderRegistry = storageProviderRegistry;
        this.generator = generator;
        this.properties = properties;
    }

    /** 解析下载请求中的图片档位：缺省或 ORIGINAL 归一为空（原图），只接受 THUMB / PREVIEW。 */
    public static String normalizeDownloadVariant(String raw) {
        if (!StringUtils.hasText(raw)) {
            return null;
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        if ("ORIGINAL".equals(normalized)) {
            return null;
        }
        if (VARIANT_THUMB.equals(normalized) || VARIANT_PREVIEW.equals(normalized)) {
            return normalized;
        }
        throw new BizException(400, "不支持的图片下载档位");
    }

    /** 下载要下发的对象：可能是原图、缩略图或预览图 */
    public record DownloadObject(StorageObjectResource resource, String mimeType, long size, boolean originalFallback) {
        public DownloadObject(StorageObjectResource resource, String mimeType, long size) {
            this(resource, mimeType, size, false);
        }
    }

    /**
     * 按票据上的图片档位解析下载对象。
     * 档位为空或非图片时返回原图；派生版本未就绪或读取失败时，仅回退到足够小的原图。
     * 历史上未处理过的图片只排队，不在下载事务内补生成。
     */
    public DownloadObject loadForDownload(Long attachmentRefId,
                                          String storageProvider,
                                          String bucketName,
                                          String objectKey,
                                          String mimeType,
                                          String imageVariant) {
        return loadForDownload(attachmentRefId, storageProvider, bucketName, objectKey, mimeType, imageVariant, false);
    }

    public DownloadObject loadForDownload(Long attachmentRefId, String storageProvider, String bucketName,
                                          String objectKey, String mimeType, String imageVariant, boolean inlineAvatar) {
        StorageProvider provider = storageProviderRegistry.require(storageProvider);
        boolean image = mimeType != null && mimeType.trim().toLowerCase(Locale.ROOT).startsWith("image/");
        if (imageVariant == null || !image) {
            return loadOriginal(provider, bucketName, objectKey, mimeType);
        }
        var attachment = attachmentRefRepository.getAttachmentOrThrow(attachmentRefId);
        Long fileObjectId = attachment.fileObjectId();
        ImageVariantRow row = fileObjectRepository.findImageVariantById(fileObjectId);
        if (row != null && needsGeneration(row, false)) {
            generateAsync(fileObjectId);
        }
        boolean thumb = VARIANT_THUMB.equals(imageVariant);
        String variantKey = row == null ? null : (thumb ? row.thumbObjectKey() : row.previewObjectKey());
        if (StringUtils.hasText(variantKey)) {
            try {
                StorageObjectResource resource = provider.loadObject(bucketName, variantKey);
                String variantMime = variantKey.endsWith(".png") ? MIME_PNG : MIME_JPEG;
                return new DownloadObject(resource, variantMime, resource.size());
            } catch (StorageObjectMissingException e) {
                if (ImageVariantGenerator.STATUS_READY.equals(row.imageVariantStatus())) {
                    enqueue(fileObjectId, () -> {
                        if (fileObjectRepository.markReadyVariantMissing(row, thumb, variantKey)) {
                            ensureVariants(fileObjectId, true);
                        }
                    });
                }
            } catch (BizException e) {
                if (e.getHttpStatus().is5xxServerError()) throw e;
                log.warn("图片档位读取失败 attachmentRefId={} variant={}", attachmentRefId, imageVariant, e);
            }
        }
        Long originalSize = row == null ? attachment.fileSize() : row.fileSize();
        long fallbackLimit = VARIANT_THUMB.equals(imageVariant) ? properties.getSkipBelowBytes()
            : ("image/gif".equalsIgnoreCase(mimeType) ? properties.getAnimatedMaxBytes() : properties.getPreviewMinBytes());
        // 仅已授权且确认跳过派生的内联头像放宽到上传上限；等待生成或读取失败不扩大回退。
        if (inlineAvatar && thumb && "USER_AVATAR".equals(attachment.ownerType())
            && row != null && STATUS_SKIPPED.equals(row.imageVariantStatus()) && !StringUtils.hasText(variantKey)
            && AVATAR_TYPES.contains(mimeType.toLowerCase(Locale.ROOT))) {
            fallbackLimit = MAX_AVATAR_BYTES;
        }
        if (originalSize != null && originalSize > 0 && originalSize <= fallbackLimit) {
            DownloadObject fallback = loadBoundedFallback(provider, bucketName, objectKey, mimeType, fallbackLimit);
            if (fallback != null) return fallback;
        }
        throw new BizException(404, "图片派生版本不可用，可稍后重试或查看原图");
    }

    private DownloadObject loadBoundedFallback(StorageProvider provider, String bucketName, String objectKey,
                                               String mimeType, long fallbackLimit) {
        StorageObjectResource stored = provider.loadObject(bucketName, objectKey);
        try (InputStream stream = stored.resource().getInputStream()) {
            Long length = stored.size();
            if (length == null || length <= 0 || length > fallbackLimit || length >= Integer.MAX_VALUE - 8L) {
                return null;
            }
            // 对象存储的长度与读取期间的实际内容也可能不同；最多多读一个字节确认。
            byte[] bytes = stream.readNBytes(length.intValue() + 1);
            if (bytes.length != length) return null;
            return new DownloadObject(new StorageObjectResource(new ByteArrayResource(bytes), length), mimeType, length, true);
        } catch (IOException e) {
            return null;
        }
    }

    private DownloadObject loadOriginal(StorageProvider provider,
                                        String bucketName,
                                        String objectKey,
                                        String mimeType) {
        StorageObjectResource resource = provider.loadObject(bucketName, objectKey);
        return new DownloadObject(resource, mimeType, resource.size());
    }

    /** 上传完成后在后台生成；生成失败不影响已完成的发送 */
    public void generateAsync(Long fileObjectId) {
        enqueue(fileObjectId, () -> ensureVariants(fileObjectId));
    }

    private void enqueue(Long fileObjectId, Runnable generate) {
        if (!pending.add(fileObjectId)) {
            return;
        }
        try {
            executor.execute(() -> {
                try {
                    generate.run();
                } catch (RuntimeException e) {
                    log.warn("图片派生后台查询失败 fileObjectId={}", fileObjectId, e);
                } finally {
                    pending.remove(fileObjectId);
                }
            });
        } catch (RejectedExecutionException e) {
            // 满队列时由后续访问补排，不能把生成退回下载线程。
            pending.remove(fileObjectId);
        }
    }

    /**
     * 确保派生版本已就绪并返回最新状态。
     * 未处理过或失败冷却结束的文件会在此尝试生成；已跳过或已就绪的直接返回。
     */
    public ImageVariantRow ensureVariants(Long fileObjectId) {
        return ensureVariants(fileObjectId, false);
    }

    private ImageVariantRow ensureVariants(Long fileObjectId, boolean ownsRepair) {
        ImageVariantRow row = fileObjectRepository.findImageVariantById(fileObjectId);
        if (row == null || !needsGeneration(row, ownsRepair)) {
            return row;
        }
        lock.lock();
        try {
            row = fileObjectRepository.findImageVariantById(fileObjectId);
            if (row == null || !needsGeneration(row, ownsRepair)) {
                return row;
            }
            generate(row);
            return fileObjectRepository.findImageVariantById(fileObjectId);
        } catch (Exception e) {
            // 多为对象存储读写异常：标记为失败，下次访问时重试
            log.warn("图片派生版本生成失败 fileObjectId={}", fileObjectId, e);
            markFailed(fileObjectId);
            return null;
        } finally {
            lock.unlock();
        }
    }

    // 记录失败状态本身也不能影响调用方：返回 null 表示"状态未知"，调用方按回退原图处理
    private void markFailed(Long fileObjectId) {
        try {
            fileObjectRepository.markImageVariantStatus(fileObjectId, STATUS_FAILED);
        } catch (RuntimeException e) {
            log.warn("图片派生版本失败状态写入异常 fileObjectId={}", fileObjectId, e);
        }
    }

    private boolean needsGeneration(ImageVariantRow row, boolean ownsRepair) {
        if (row.imageVariantStatus() != null
            && !STATUS_FAILED.equals(row.imageVariantStatus())) {
            return false;
        }
        if (!ownsRepair && STATUS_FAILED.equals(row.imageVariantStatus()) && row.updatedAt() != null
            && row.updatedAt().plusSeconds(30).isAfter(LocalDateTime.now())) {
            return false;
        }
        String mimeType = row.mimeType();
        return mimeType != null && mimeType.trim().toLowerCase(Locale.ROOT).startsWith("image/");
    }

    private void generate(ImageVariantRow row) throws IOException {
        int limit = (int) Math.max(0, Math.min(properties.getMaxSourceBytes(), Integer.MAX_VALUE - 8L));
        if (row.fileSize() != null && row.fileSize() > limit) {
            fileObjectRepository.markImageVariantStatus(row.id(), STATUS_SKIPPED);
            return;
        }
        byte[] source = readSource(row, limit);
        if (source == null) {
            fileObjectRepository.markImageVariantStatus(row.id(), STATUS_SKIPPED);
            return;
        }
        ImageVariantGenerator.Result result = generator.generate(source, row.mimeType());
        if (!ImageVariantGenerator.STATUS_READY.equals(result.status())) {
            fileObjectRepository.markImageVariantStatus(row.id(), STATUS_SKIPPED);
            return;
        }
        // 对象键由原图对象键推导，迁移存储时可随原图一并搬迁
        String thumbObjectKey = row.objectKey() + THUMB_SUFFIX + result.thumbnail().extension();
        String previewObjectKey = result.preview() == null
            ? null
            : row.objectKey() + PREVIEW_SUFFIX + result.preview().extension();
        StorageProvider provider = storageProviderRegistry.require(row.storageProvider());
        provider.putObject(row.bucketName(), thumbObjectKey, result.thumbnail().bytes(), result.thumbnail().mimeType());
        if (result.preview() != null) {
            provider.putObject(row.bucketName(), previewObjectKey, result.preview().bytes(), result.preview().mimeType());
        }
        fileObjectRepository.saveImageVariants(
            row.id(),
            result.sourceWidth(),
            result.sourceHeight(),
            thumbObjectKey,
            result.thumbnail().bytes().length,
            previewObjectKey,
            result.preview() == null ? null : (long) result.preview().bytes().length
        );
    }

    private byte[] readSource(ImageVariantRow row, int limit) throws IOException {
        StorageObjectResource object = storageProviderRegistry.require(row.storageProvider())
            .loadObject(row.bucketName(), row.objectKey());
        try (InputStream inputStream = object.resource().getInputStream()) {
            if (object.size() != null && object.size() > limit) {
                return null;
            }
            byte[] source = inputStream.readNBytes(limit + 1);
            return source.length <= limit ? source : null;
        }
    }

    @PreDestroy
    void shutdown() {
        executor.shutdownNow();
    }
}
