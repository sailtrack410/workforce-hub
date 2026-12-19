package com.workforcehub.file.repository;

import java.time.LocalDateTime;

/**
 * 文件对象的原图信息与图片派生版本（缩略图 / 预览图）信息。
 */
public record ImageVariantRow(
    Long id,
    String storageProvider,
    String bucketName,
    String objectKey,
    Long fileSize,
    String mimeType,
    /** READY / SKIPPED / FAILED，null 表示尚未处理 */
    String imageVariantStatus,
    String thumbObjectKey,
    String previewObjectKey,
    Long previewFileSize,
    LocalDateTime updatedAt
) {}
