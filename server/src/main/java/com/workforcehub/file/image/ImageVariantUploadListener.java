package com.workforcehub.file.image;

import com.workforcehub.common.event.file.FileUploadedEvent;
import com.workforcehub.file.repository.AttachmentRefRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

import java.util.Locale;

/**
 * 文件上传完成后，为图片生成缩略图与预览图。
 * 事件在事务提交后发出，生成在后台进行，不影响上传接口的返回。
 */
@Component
public class ImageVariantUploadListener {

    private static final Logger log = LoggerFactory.getLogger(ImageVariantUploadListener.class);

    private final AttachmentRefRepository attachmentRefRepository;
    private final ImageVariantService imageVariantService;

    public ImageVariantUploadListener(AttachmentRefRepository attachmentRefRepository,
                                      ImageVariantService imageVariantService) {
        this.attachmentRefRepository = attachmentRefRepository;
        this.imageVariantService = imageVariantService;
    }

    @EventListener
    public void onFileUploaded(FileUploadedEvent event) {
        try {
            String mimeType = event.mimeType();
            if (mimeType == null || !mimeType.trim().toLowerCase(Locale.ROOT).startsWith("image/")) {
                return;
            }
            Long fileObjectId = attachmentRefRepository.getAttachmentOrThrow(event.attachmentRefId()).fileObjectId();
            imageVariantService.generateAsync(fileObjectId);
        } catch (RuntimeException e) {
            log.warn("图片派生版本任务提交失败 attachmentRefId={}", event.attachmentRefId(), e);
        }
    }
}
