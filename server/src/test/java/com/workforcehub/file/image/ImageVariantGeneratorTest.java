package com.workforcehub.file.image;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Random;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ImageVariantGeneratorTest {

    private ImageVariantProperties properties;
    private ImageVariantGenerator generator;

    @BeforeEach
    void setUp() {
        properties = new ImageVariantProperties();
        generator = new ImageVariantGenerator(properties);
    }

    @Test
    void largeOpaqueImageProducesSmallerThumbnailAndPreview() throws IOException {
        byte[] source = png(3200, 2000, false);

        ImageVariantGenerator.Result result = generator.generate(source, "image/png");

        assertEquals(ImageVariantGenerator.STATUS_READY, result.status());
        assertEquals(3200, result.sourceWidth());
        assertEquals(2000, result.sourceHeight());
        assertEquals("image/jpeg", result.thumbnail().mimeType());
        assertEquals(240, result.thumbnail().width());
        assertEquals(150, result.thumbnail().height());
        assertEquals("image/jpeg", result.preview().mimeType());
        assertEquals(1600, result.preview().width());
        assertEquals(1000, result.preview().height());
        assertTrue(result.thumbnail().bytes().length < source.length / 20,
            "缩略图应远小于原图");
        assertTrue(result.preview().bytes().length < source.length / 2,
            "预览图应明显小于原图");
    }

    @Test
    void transparentImageKeepsPngOutput() throws IOException {
        byte[] source = png(1200, 900, true);

        ImageVariantGenerator.Result result = generator.generate(source, "image/png");

        assertEquals(ImageVariantGenerator.STATUS_READY, result.status());
        assertEquals("image/png", result.thumbnail().mimeType());
        assertEquals("image/png", result.preview().mimeType());
    }

    @Test
    void smallImageIsSkippedSoOriginalIsUsedDirectly() throws IOException {
        byte[] source = png(120, 80, false);

        ImageVariantGenerator.Result result = generator.generate(source, "image/png");

        assertEquals(ImageVariantGenerator.STATUS_SKIPPED, result.status());
        assertNull(result.thumbnail());
    }

    @Test
    void imageWithinPreviewEdgeGetsThumbnailButNoPreview() throws IOException {
        // 边长不超过预览图尺寸且体积不大的图片，点开直接使用原图
        properties.setPreviewMinBytes(16L * 1024 * 1024);
        byte[] source = png(1200, 900, false);

        ImageVariantGenerator.Result result = generator.generate(source, "image/png");

        assertEquals(ImageVariantGenerator.STATUS_READY, result.status());
        assertNotNull(result.thumbnail());
        assertNull(result.preview(), "无需预览图时应直接使用原图");
    }

    @Test
    void imageNotLargerThanThumbnailEdgeIsReEncodedAtOriginalSize() throws IOException {
        // 尺寸不超过缩略图边长、但体积偏大的图片：尺寸保持不变，只做重新压缩
        properties.setSkipBelowBytes(64);
        byte[] source = png(200, 100, false);

        ImageVariantGenerator.Result result = generator.generate(source, "image/png");

        assertEquals(ImageVariantGenerator.STATUS_READY, result.status());
        assertEquals(200, result.thumbnail().width());
        assertEquals(100, result.thumbnail().height());
        assertNull(result.preview());
        assertEquals(200, ImageIO.read(new ByteArrayInputStream(result.thumbnail().bytes())).getWidth());
    }

    @Test
    void nonImageAndUndecodableContentAreSkipped() {
        assertEquals(ImageVariantGenerator.STATUS_SKIPPED,
            generator.generate("plain text".getBytes(StandardCharsets.UTF_8), "text/plain").status());
        assertEquals(ImageVariantGenerator.STATUS_SKIPPED,
            generator.generate("not an image".getBytes(StandardCharsets.UTF_8), "image/heic").status());
        assertEquals(ImageVariantGenerator.STATUS_SKIPPED,
            generator.generate("<svg/>".getBytes(StandardCharsets.UTF_8), "image/svg+xml").status());
        assertEquals(ImageVariantGenerator.STATUS_SKIPPED,
            generator.generate(new byte[] {1, 2, 3}, null).status());
    }

    @Test
    void oversizedSourceIsSkipped() throws IOException {
        properties.setMaxSourcePixels(1000);
        byte[] source = png(120, 80, false);

        assertEquals(ImageVariantGenerator.STATUS_SKIPPED, generator.generate(source, "image/png").status());

        properties.setMaxSourcePixels(150_000_000L);
        properties.setMaxSourceBytes(100);
        assertEquals(ImageVariantGenerator.STATUS_SKIPPED, generator.generate(source, "image/png").status());
    }

    @Test
    void exifOrientationIsAppliedToJpeg() throws IOException {
        // 摆正后的画面：800×400，左上角 160×160 为红色，其余为蓝色
        BufferedImage upright = new BufferedImage(800, 400, BufferedImage.TYPE_INT_RGB);
        for (int x = 0; x < 800; x++) {
            for (int y = 0; y < 400; y++) {
                upright.setRGB(x, y, x < 160 && y < 160 ? Color.RED.getRGB() : Color.BLUE.getRGB());
            }
        }
        // 相机按 EXIF 方向 6 存放：显示时需顺时针转 90 度，所以存放的是逆时针转过的画面
        BufferedImage stored = rotate(upright, false);

        byte[] jpeg = withExifOrientation(jpeg(stored), 6);

        ImageVariantGenerator.Result result = generator.generate(jpeg, "image/jpeg");

        assertEquals(ImageVariantGenerator.STATUS_READY, result.status());
        BufferedImage thumbnail = ImageIO.read(new ByteArrayInputStream(result.thumbnail().bytes()));
        assertEquals(240, thumbnail.getWidth());
        assertEquals(120, thumbnail.getHeight());
        assertTrue(isReddish(thumbnail.getRGB(12, 6)), "左上角应为红色");
        assertTrue(isBluish(thumbnail.getRGB(220, 6)), "右上角应为蓝色");
        assertTrue(isBluish(thumbnail.getRGB(12, 110)), "左下角应为蓝色");
    }

    @Test
    void everyExifOrientationRestoresUprightImage() {
        // 摆正后的画面：四个象限颜色各不相同，用来判断方向
        Color[] colors = {Color.RED, Color.GREEN, Color.BLUE, Color.YELLOW};
        int width = 60;
        int height = 30;
        BufferedImage upright = uprightImage(width, height, colors);
        // EXIF 对各方向的定义：显示时依次施加的操作
        String[][] displayOps = {
            {},
            {"mirrorH"},
            {"rotCW", "rotCW"},
            {"mirrorV"},
            {"mirrorH", "rotCCW"},
            {"rotCW"},
            {"mirrorH", "rotCW"},
            {"rotCCW"},
        };
        for (int orientation = 1; orientation <= 8; orientation++) {
            // 相机存放的像素 = 把摆正画面按相反操作还原
            BufferedImage stored = upright;
            String[] ops = displayOps[orientation - 1];
            for (int i = ops.length - 1; i >= 0; i--) {
                stored = switch (ops[i]) {
                    case "mirrorH" -> mirrorH(stored);
                    case "mirrorV" -> mirrorV(stored);
                    case "rotCW" -> rotate(stored, false);
                    default -> rotate(stored, true);
                };
            }

            BufferedImage restored = ImageVariantGenerator.applyOrientation(stored, orientation);

            assertEquals(width, restored.getWidth(), "方向 " + orientation + " 宽度");
            assertEquals(height, restored.getHeight(), "方向 " + orientation + " 高度");
            assertSameColor(colors[0], upright, restored, 6, 4, orientation);
            assertSameColor(colors[1], upright, restored, width - 7, 4, orientation);
            assertSameColor(colors[2], upright, restored, 6, height - 5, orientation);
            assertSameColor(colors[3], upright, restored, width - 7, height - 5, orientation);
        }
    }

    private static void assertSameColor(Color color, BufferedImage upright, BufferedImage restored,
                                        int x, int y, int orientation) {
        assertEquals(color.getRGB(), upright.getRGB(x, y));
        int actual = restored.getRGB(x, y);
        assertTrue(Math.abs(color.getRed() - ((actual >> 16) & 0xFF)) < 8
                && Math.abs(color.getGreen() - ((actual >> 8) & 0xFF)) < 8
                && Math.abs(color.getBlue() - (actual & 0xFF)) < 8,
            "方向 " + orientation + " 位置 (" + x + "," + y + ") 颜色不符: " + Integer.toHexString(actual));
    }

    // 左上红、右上绿、左下蓝、右下黄
    private static BufferedImage uprightImage(int width, int height, Color[] colors) {
        BufferedImage image = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
        for (int x = 0; x < width; x++) {
            for (int y = 0; y < height; y++) {
                int quadrant = (x >= width / 2 ? 1 : 0) + (y >= height / 2 ? 2 : 0);
                image.setRGB(x, y, colors[quadrant].getRGB());
            }
        }
        return image;
    }

    private static BufferedImage mirrorH(BufferedImage in) {
        BufferedImage out = new BufferedImage(in.getWidth(), in.getHeight(), BufferedImage.TYPE_INT_RGB);
        for (int x = 0; x < in.getWidth(); x++) {
            for (int y = 0; y < in.getHeight(); y++) {
                out.setRGB(x, y, in.getRGB(in.getWidth() - 1 - x, y));
            }
        }
        return out;
    }

    private static BufferedImage mirrorV(BufferedImage in) {
        BufferedImage out = new BufferedImage(in.getWidth(), in.getHeight(), BufferedImage.TYPE_INT_RGB);
        for (int x = 0; x < in.getWidth(); x++) {
            for (int y = 0; y < in.getHeight(); y++) {
                out.setRGB(x, y, in.getRGB(x, in.getHeight() - 1 - y));
            }
        }
        return out;
    }

    /** clockwise 为 true 表示顺时针旋转 90 度，否则逆时针 */
    private static BufferedImage rotate(BufferedImage in, boolean clockwise) {
        BufferedImage out = new BufferedImage(in.getHeight(), in.getWidth(), BufferedImage.TYPE_INT_RGB);
        for (int x = 0; x < out.getWidth(); x++) {
            for (int y = 0; y < out.getHeight(); y++) {
                int sx = clockwise ? y : in.getWidth() - 1 - y;
                int sy = clockwise ? in.getHeight() - 1 - x : x;
                out.setRGB(x, y, in.getRGB(sx, sy));
            }
        }
        return out;
    }

    private static boolean isReddish(int rgb) {
        return ((rgb >> 16) & 0xFF) > 180 && ((rgb >> 8) & 0xFF) < 80;
    }

    private static boolean isBluish(int rgb) {
        return (rgb & 0xFF) > 180 && ((rgb >> 16) & 0xFF) < 80;
    }

    /** 生成带渐变和噪点的图片，使压缩后的体积接近真实截图 */
    private static byte[] png(int width, int height, boolean alpha) throws IOException {
        BufferedImage image = new BufferedImage(width, height, alpha ? BufferedImage.TYPE_INT_ARGB : BufferedImage.TYPE_INT_RGB);
        Random random = new Random(42);
        for (int x = 0; x < width; x++) {
            for (int y = 0; y < height; y++) {
                int r = (x * 255 / width + random.nextInt(60)) & 0xFF;
                int g = (y * 255 / height + random.nextInt(60)) & 0xFF;
                int b = 128 + random.nextInt(60);
                int a = alpha ? (x % 40 < 20 ? 255 : 0) : 255;
                image.setRGB(x, y, (a << 24) | (r << 16) | (g << 8) | b);
            }
        }
        Graphics2D graphics = image.createGraphics();
        graphics.setColor(Color.WHITE);
        for (int i = 0; i < 60; i++) {
            graphics.fillRect(random.nextInt(width), random.nextInt(height), random.nextInt(200), random.nextInt(40));
        }
        graphics.dispose();
        return encode(image, "png");
    }

    private static byte[] jpeg(BufferedImage image) throws IOException {
        return encode(image, "jpg");
    }

    private static byte[] encode(BufferedImage image, String format) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(image, format, out);
        return out.toByteArray();
    }

    /** 在 JPEG 的 SOI 之后插入只含方向信息的 EXIF APP1 段 */
    private static byte[] withExifOrientation(byte[] jpeg, int orientation) {
        byte[] tiff = new byte[32];
        ByteBuffer buffer = ByteBuffer.wrap(tiff);
        buffer.order(java.nio.ByteOrder.LITTLE_ENDIAN);
        buffer.putShort((short) 0x4949);      // II：小端
        buffer.putShort((short) 0x002A);      // TIFF 版本
        buffer.putInt(8);                     // 第一个 IFD 的偏移
        buffer.putShort((short) 1);           // 目录项数
        buffer.putShort((short) 0x0112);      // Orientation 标签
        buffer.putShort((short) 3);           // 类型：SHORT
        buffer.putInt(1);                     // 数量
        buffer.putShort((short) orientation); // 值
        buffer.putShort((short) 0);
        buffer.putInt(0);                     // 下一个 IFD：无

        byte[] app1 = new byte[4 + 6 + 26];
        app1[0] = (byte) 0xFF;
        app1[1] = (byte) 0xE1;
        app1[2] = 0;
        app1[3] = (byte) (app1.length - 2);
        System.arraycopy("Exif\0\0".getBytes(StandardCharsets.US_ASCII), 0, app1, 4, 6);
        System.arraycopy(tiff, 0, app1, 10, 26);

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(jpeg, 0, 2);
        out.write(app1, 0, app1.length);
        out.write(jpeg, 2, jpeg.length - 2);
        return out.toByteArray();
    }
}
