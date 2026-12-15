package com.workforcehub.file.image;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

/**
 * 图片派生版本（缩略图 / 预览图）生成参数。
 * 部署环境带宽和屏幕差异较大，尺寸与质量均可按需调整。
 */
@ConfigurationProperties(prefix = "workforce.file.image-variant")
@Component
public class ImageVariantProperties {

    /** 缩略图最长边（像素），用于聊天列表 */
    private int thumbEdge = 240;

    /** 预览图最长边（像素），点开图片后默认显示 */
    private int previewEdge = 1600;

    /** 不透明图片的 JPEG 输出质量（0~1） */
    private double jpegQuality = 0.82;

    /** 原图不超过该字节数且边长不超过缩略图边长时，直接使用原图 */
    private long skipBelowBytes = 32 * 1024L;

    /** 原图超过该字节数时才生成预览图（否则点开直接显示原图） */
    private long previewMinBytes = 256 * 1024L;

    /** 不超过该字节数的多帧图片（如 GIF 动图）直接使用原图，保留动画 */
    private long animatedMaxBytes = 2L * 1024 * 1024;

    /** 超过该像素数的原图不生成派生版本 */
    private long maxSourcePixels = 150_000_000L;

    /** 超过该字节数的原图不生成派生版本，避免占用过多堆内存 */
    private long maxSourceBytes = 64L * 1024 * 1024;

    public int getThumbEdge() {
        return thumbEdge;
    }

    public void setThumbEdge(int thumbEdge) {
        this.thumbEdge = thumbEdge;
    }

    public int getPreviewEdge() {
        return previewEdge;
    }

    public void setPreviewEdge(int previewEdge) {
        this.previewEdge = previewEdge;
    }

    public double getJpegQuality() {
        return jpegQuality;
    }

    public void setJpegQuality(double jpegQuality) {
        this.jpegQuality = jpegQuality;
    }

    public long getSkipBelowBytes() {
        return skipBelowBytes;
    }

    public void setSkipBelowBytes(long skipBelowBytes) {
        this.skipBelowBytes = skipBelowBytes;
    }

    public long getPreviewMinBytes() {
        return previewMinBytes;
    }

    public void setPreviewMinBytes(long previewMinBytes) {
        this.previewMinBytes = previewMinBytes;
    }

    public long getAnimatedMaxBytes() {
        return animatedMaxBytes;
    }

    public void setAnimatedMaxBytes(long animatedMaxBytes) {
        this.animatedMaxBytes = animatedMaxBytes;
    }

    public long getMaxSourcePixels() {
        return maxSourcePixels;
    }

    public void setMaxSourcePixels(long maxSourcePixels) {
        this.maxSourcePixels = maxSourcePixels;
    }

    public long getMaxSourceBytes() {
        return maxSourceBytes;
    }

    public void setMaxSourceBytes(long maxSourceBytes) {
        this.maxSourceBytes = maxSourceBytes;
    }
}
