-- 图片派生版本：缩略图（聊天列表）与预览图（点开查看），原图只在对应用户主动选择时下发。
-- 派生对象归属文件对象而非附件引用：同一文件被多处引用时只生成一次。
-- 对象键由原对象键确定性推导（<原键>.thumb.<ext> / <原键>.preview.<ext>），迁移存储时可直接随原图一并搬迁。
ALTER TABLE `sys_file_object`
    ADD COLUMN `image_width`          INT          DEFAULT NULL COMMENT '原图宽度(像素)' AFTER `content_sha256`,
    ADD COLUMN `image_height`         INT          DEFAULT NULL COMMENT '原图高度(像素)' AFTER `image_width`,
    ADD COLUMN `thumb_object_key`     VARCHAR(512) DEFAULT NULL COMMENT '缩略图对象键' AFTER `image_height`,
    ADD COLUMN `thumb_file_size`      BIGINT       DEFAULT NULL COMMENT '缩略图大小(字节)' AFTER `thumb_object_key`,
    ADD COLUMN `preview_object_key`   VARCHAR(512) DEFAULT NULL COMMENT '预览图对象键' AFTER `thumb_file_size`,
    ADD COLUMN `preview_file_size`    BIGINT       DEFAULT NULL COMMENT '预览图大小(字节)' AFTER `preview_object_key`,
    ADD COLUMN `image_variant_status` VARCHAR(16)  DEFAULT NULL COMMENT '派生状态: READY/SKIPPED/FAILED，NULL 表示未处理' AFTER `preview_file_size`;
