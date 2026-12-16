package com.workforcehub.file.image;

import net.coobird.thumbnailator.Thumbnails;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import javax.imageio.ImageIO;
import javax.imageio.ImageReadParam;
import javax.imageio.ImageReader;
import javax.imageio.stream.ImageInputStream;
import java.awt.AlphaComposite;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.geom.AffineTransform;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Iterator;
import java.util.Locale;

/**
 * 图片派生版本生成器：由原图字节生成缩略图与预览图。
 * 只负责纯计算，不访问存储和数据库；任何无法处理的情况都返回"跳过"，由调用方回退原图。
 */
@Component
public class ImageVariantGenerator {

    public static final String STATUS_READY = "READY";
    public static final String STATUS_SKIPPED = "SKIPPED";

    private static final Logger log = LoggerFactory.getLogger(ImageVariantGenerator.class);

    private static final String FORMAT_JPEG = "jpg";
    private static final String FORMAT_PNG = "png";
    private static final String MIME_JPEG = "image/jpeg";
    private static final String MIME_PNG = "image/png";

    private final ImageVariantProperties properties;

    public ImageVariantGenerator(ImageVariantProperties properties) {
        this.properties = properties;
    }

    /** 编码后的派生图片 */
    public record Encoded(byte[] bytes, String mimeType, int width, int height) {
        public String extension() {
            return MIME_JPEG.equals(mimeType) ? FORMAT_JPEG : FORMAT_PNG;
        }
    }

    /** 生成结果；preview 为 null 表示点开时直接使用原图 */
    public record Result(String status, int sourceWidth, int sourceHeight, Encoded thumbnail, Encoded preview) {}

    public Result generate(byte[] source, String mimeType) {
        if (source.length > properties.getMaxSourceBytes()) {
            return skipped();
        }
        String normalizedMime = mimeType == null ? "" : mimeType.trim().toLowerCase(Locale.ROOT);
        if (!normalizedMime.startsWith("image/") || "image/svg+xml".equals(normalizedMime)) {
            return skipped();
        }
        try {
            return generateImage(source, normalizedMime);
        } catch (Exception e) {
            // 解码或编码失败：不生成派生版本，使用方回退原图
            log.warn("图片派生版本生成失败，已回退原图: {}", e.toString());
            return skipped();
        }
    }

    private Result generateImage(byte[] source, String mimeType) throws IOException {
        try (ImageInputStream input = ImageIO.createImageInputStream(new ByteArrayInputStream(source))) {
            Iterator<ImageReader> readers = ImageIO.getImageReaders(input);
            // 运行环境无法解码的格式（如 HEIC、WebP 原图）直接跳过
            if (!readers.hasNext()) {
                return skipped();
            }
            ImageReader reader = readers.next();
            try {
                // 数据在内存中，可任意回读；需要保留元数据以读取 EXIF 方向和总帧数
                reader.setInput(input, false, false);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                long pixels = (long) width * height;
                if (width <= 0 || height <= 0 || pixels > properties.getMaxSourcePixels()) {
                    return skipped();
                }
                long maxEdge = Math.max(width, height);
                boolean multiFrame = isMultiFrame(reader);
                if (multiFrame && source.length <= properties.getAnimatedMaxBytes()) {
                    // 小体积动图直接使用原图，保留动画
                    return skipped();
                }
                if (!multiFrame
                    && source.length <= properties.getSkipBelowBytes()
                    && maxEdge <= properties.getThumbEdge()) {
                    return skipped();
                }

                // 按预览图目标尺寸做降采样解码：内存占用与目标尺寸相关，而不是与原图分辨率相关
                int sample = (int) Math.max(1L, maxEdge / Math.round(properties.getPreviewEdge() * 1.5d));
                int orientation = readExifOrientation(source);
                ImageReadParam readParam = reader.getDefaultReadParam();
                if (sample > 1) {
                    readParam.setSourceSubsampling(sample, sample, 0, 0);
                }
                BufferedImage decoded = reader.read(0, readParam);
                decoded = applyOrientation(decoded, orientation);

                String format = decoded.getColorModel().hasAlpha() ? FORMAT_PNG : FORMAT_JPEG;
                Encoded thumbnail = encode(decoded, properties.getThumbEdge(), format);
                Encoded preview = source.length > properties.getPreviewMinBytes() || maxEdge > properties.getPreviewEdge()
                    ? encode(decoded, properties.getPreviewEdge(), format)
                    : null;
                return new Result(STATUS_READY, width, height, thumbnail, preview);
            } finally {
                reader.dispose();
            }
        }
    }

    private boolean isMultiFrame(ImageReader reader) {
        try {
            return reader.getNumImages(true) > 1;
        } catch (IOException e) {
            return false;
        }
    }

    /**
     * 读取 JPEG 的 EXIF 方向（1~8）。手机照片的方向记录在 EXIF 中，标准图像解码不会自动应用。
     * 非 JPEG、没有 EXIF 或解析失败时返回 1（无需旋转）。
     */
    static int readExifOrientation(byte[] data) {
        if (data.length < 4 || (data[0] & 0xFF) != 0xFF || (data[1] & 0xFF) != 0xD8) {
            return 1;
        }
        int offset = 2;
        while (offset + 4 <= data.length) {
            if ((data[offset] & 0xFF) != 0xFF) {
                return 1;
            }
            int marker = data[offset + 1] & 0xFF;
            if (marker == 0xD8 || marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
                offset += 2;
                continue;
            }
            // 已到图像数据段，说明没有 EXIF
            if (marker == 0xDA || marker == 0xD9) {
                return 1;
            }
            int length = ((data[offset + 2] & 0xFF) << 8) | (data[offset + 3] & 0xFF);
            if (length < 2) {
                return 1;
            }
            if (marker == 0xE1 && startsWith(data, offset + 4, EXIF_HEADER)) {
                return parseExifOrientation(data, offset + 4 + EXIF_HEADER.length);
            }
            offset += 2 + length;
        }
        return 1;
    }

    private static final byte[] EXIF_HEADER = {'E', 'x', 'i', 'f', 0, 0};

    private static boolean startsWith(byte[] data, int offset, byte[] prefix) {
        if (offset + prefix.length > data.length) {
            return false;
        }
        for (int i = 0; i < prefix.length; i++) {
            if (data[offset + i] != prefix[i]) {
                return false;
            }
        }
        return true;
    }

    /** 在 TIFF 结构的第 0 个目录中查找方向标签（0x0112） */
    private static int parseExifOrientation(byte[] data, int tiffStart) {
        try {
            boolean littleEndian = data[tiffStart] == 'I' && data[tiffStart + 1] == 'I';
            if (!littleEndian && !(data[tiffStart] == 'M' && data[tiffStart + 1] == 'M')) {
                return 1;
            }
            int directory = tiffStart + readInt(data, tiffStart + 4, littleEndian);
            int entries = readShort(data, directory, littleEndian);
            for (int i = 0; i < entries; i++) {
                int entry = directory + 2 + i * 12;
                if (readShort(data, entry, littleEndian) == 0x0112) {
                    int orientation = readShort(data, entry + 8, littleEndian);
                    return orientation >= 1 && orientation <= 8 ? orientation : 1;
                }
            }
        } catch (RuntimeException e) {
            // 数据被截断或偏移非法：按无需旋转处理
        }
        return 1;
    }

    private static int readShort(byte[] data, int offset, boolean littleEndian) {
        int a = data[offset] & 0xFF;
        int b = data[offset + 1] & 0xFF;
        return littleEndian ? (b << 8) | a : (a << 8) | b;
    }

    private static int readInt(byte[] data, int offset, boolean littleEndian) {
        int a = readShort(data, offset, littleEndian);
        int b = readShort(data, offset + 2, littleEndian);
        return littleEndian ? (b << 16) | a : (a << 16) | b;
    }

    /**
     * 按 EXIF 方向摆正图片。方向 2~4 为翻转，5~8 为旋转并伴随宽高互换。
     */
    static BufferedImage applyOrientation(BufferedImage image, int orientation) {
        if (orientation <= 1 || orientation > 8) {
            return image;
        }
        int width = image.getWidth();
        int height = image.getHeight();
        boolean swapsSides = orientation >= 5;
        int outWidth = swapsSides ? height : width;
        int outHeight = swapsSides ? width : height;
        // 以下均为"原图坐标 → 摆正后坐标"的变换
        AffineTransform transform = switch (orientation) {
            case 2 -> new AffineTransform(-1, 0, 0, 1, width, 0);
            case 3 -> new AffineTransform(-1, 0, 0, -1, width, height);
            case 4 -> new AffineTransform(1, 0, 0, -1, 0, height);
            // 沿主对角线翻转
            case 5 -> new AffineTransform(0, 1, 1, 0, 0, 0);
            // 顺时针转 90 度
            case 6 -> new AffineTransform(0, 1, -1, 0, height, 0);
            // 沿副对角线翻转
            case 7 -> new AffineTransform(0, -1, -1, 0, height, width);
            // 逆时针转 90 度
            default -> new AffineTransform(0, -1, 1, 0, 0, width);
        };
        boolean alpha = image.getColorModel().hasAlpha();
        BufferedImage output = new BufferedImage(outWidth, outHeight, alpha ? BufferedImage.TYPE_INT_ARGB : BufferedImage.TYPE_INT_RGB);
        Graphics2D graphics = output.createGraphics();
        try {
            graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
            if (alpha) {
                graphics.setComposite(AlphaComposite.Src);
            }
            graphics.drawImage(image, transform, null);
        } finally {
            graphics.dispose();
        }
        return output;
    }

    private Encoded encode(BufferedImage image, int edge, String format) throws IOException {
        double scale = Math.min(1d, (double) edge / Math.max(image.getWidth(), image.getHeight()));
        int width = Math.max(1, (int) Math.round(image.getWidth() * scale));
        int height = Math.max(1, (int) Math.round(image.getHeight() * scale));
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Thumbnails.Builder<BufferedImage> builder = Thumbnails.of(image)
            .size(width, height)
            .outputFormat(format);
        if (FORMAT_JPEG.equals(format)) {
            builder.outputQuality(properties.getJpegQuality());
        }
        builder.toOutputStream(out);
        return new Encoded(out.toByteArray(), FORMAT_JPEG.equals(format) ? MIME_JPEG : MIME_PNG, width, height);
    }

    private Result skipped() {
        return new Result(STATUS_SKIPPED, 0, 0, null, null);
    }
}
