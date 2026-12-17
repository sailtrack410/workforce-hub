-- 下载票据的图片档位：THUMB 缩略图 / PREVIEW 预览图；NULL 表示原图。
-- 下载时若对应档位不存在（小图、无法解码、非图片或生成失败），一律回退原图。
ALTER TABLE `sys_download_ticket`
    ADD COLUMN `image_variant` VARCHAR(16) DEFAULT NULL COMMENT '图片档位: THUMB/PREVIEW，NULL 为原图' AFTER `download_type`;
