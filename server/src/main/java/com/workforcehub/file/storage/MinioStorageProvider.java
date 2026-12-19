package com.workforcehub.file.storage;

import com.workforcehub.common.exception.BizException;
import com.workforcehub.common.exception.BusinessErrorCode;
import io.minio.GetObjectArgs;
import io.minio.GetObjectResponse;
import io.minio.GetPresignedObjectUrlArgs;
import io.minio.MinioClient;
import io.minio.PutObjectArgs;
import io.minio.RemoveObjectArgs;
import io.minio.StatObjectArgs;
import io.minio.StatObjectResponse;
import io.minio.errors.ErrorResponseException;
import io.minio.http.Method;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.InputStreamResource;
import org.springframework.stereotype.Component;
import org.springframework.util.StringUtils;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;
import java.util.concurrent.TimeUnit;

@Component
public class MinioStorageProvider implements StorageProvider {

    public static final String PROVIDER_CODE = "MINIO";

    private final MinioClient minioClient;
    private final String bucketName;

    public MinioStorageProvider(@Value("${minio.endpoint}") String endpoint,
                                @Value("${minio.access-key}") String accessKey,
                                @Value("${minio.secret-key}") String secretKey,
                                @Value("${minio.bucket}") String bucketName,
                                @Value("${minio.region:us-east-1}") String region) {
        MinioClient.Builder builder = MinioClient.builder()
            .endpoint(endpoint)
            .credentials(accessKey, secretKey);
        if (StringUtils.hasText(region)) {
            builder.region(region.trim());
        }
        this.minioClient = builder.build();
        this.bucketName = bucketName;
    }

    @Override
    public String providerCode() {
        return PROVIDER_CODE;
    }

    @Override
    public String defaultBucketName() {
        return bucketName;
    }

    // 生成预签名 PUT URL，前端直传 MinIO 不经过后端，减轻服务器压力
    @Override
    public StorageUploadTarget buildUploadTarget(String bucketName, String objectKey, String mimeType, int expireMinutes) {
        try {
            String uploadUrl = minioClient.getPresignedObjectUrl(GetPresignedObjectUrlArgs.builder()
                .method(Method.PUT)
                .bucket(bucketName)
                .object(objectKey)
                .expiry(expireMinutes, TimeUnit.MINUTES)
                .build());
            return new StorageUploadTarget(uploadUrl, Map.of("Content-Type", mimeType), java.time.LocalDateTime.now().plusMinutes(expireMinutes));
        } catch (Exception e) {
            throw new BizException(500, "MinIO上传地址生成失败");
        }
    }

    // 上传后校验：statObject 取大小 + 全量读取计算 SHA-256，防止传输损坏
    @Override
    public void verifyObject(String bucketName, String objectKey, String expectedSha256, Long expectedSize) {
        try {
            StatObjectResponse stat = minioClient.statObject(StatObjectArgs.builder()
                .bucket(bucketName)
                .object(objectKey)
                .build());
            if (stat.size() != expectedSize) {
                throw new BizException(422, "文件校验失败，请重新上传");
            }
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream inputStream = minioClient.getObject(GetObjectArgs.builder().bucket(bucketName).object(objectKey).build())) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = inputStream.read(buffer)) != -1) {
                    digest.update(buffer, 0, read);
                }
            }
            String actualSha256 = HexFormat.of().formatHex(digest.digest());
            if (!actualSha256.equalsIgnoreCase(expectedSha256)) {
                throw new BizException(422, "文件校验失败，请重新上传");
            }
        } catch (BizException e) {
            throw e;
        } catch (Exception e) {
            throw new BizException(500, "MinIO文件校验失败");
        }
    }

    @Override
    public StorageObjectResource loadObject(String bucketName, String objectKey) {
        GetObjectResponse object;
        try {
            // MinIO SDK 对 HEAD 的无响应体 404 会合成 NoSuchKey，不能用来判断图片确实缺失。
            object = minioClient.getObject(GetObjectArgs.builder().bucket(bucketName).object(objectKey).build());
        } catch (ErrorResponseException e) {
            String code = e.errorResponse().code();
            String header = e.response() == null ? null : e.response().header("x-minio-error-code");
            if (isMissingObject(code) && (header == null || isMissingObject(header))) {
                throw new StorageObjectMissingException();
            }
            throw new BizException(BusinessErrorCode.SERVICE_UNAVAILABLE, "文件服务暂不可用，请稍后重试");
        } catch (Exception e) {
            throw new BizException(BusinessErrorCode.SERVICE_UNAVAILABLE, "文件服务暂不可用，请稍后重试");
        }
        try {
            String header = object.headers().get("Content-Length");
            // 仅在流缺少长度时用 HEAD 补元数据；HEAD 错误不参与缺失分类。
            long size = header == null
                ? minioClient.statObject(StatObjectArgs.builder().bucket(bucketName).object(objectKey).build()).size()
                : Long.parseLong(header);
            if (size < 0) throw new IllegalStateException("图片长度未知");
            return new StorageObjectResource(new InputStreamResource(object), size);
        } catch (Exception e) {
            try { object.close(); } catch (Exception ignored) { /* 保留初始错误 */ }
            throw new BizException(BusinessErrorCode.SERVICE_UNAVAILABLE, "文件服务暂不可用，请稍后重试");
        }
    }

    private static boolean isMissingObject(String code) {
        return "NoSuchKey".equals(code) || "NoSuchObject".equals(code);
    }

    @Override
    public void putObject(String bucketName, String objectKey, byte[] content, String mimeType) {
        try {
            minioClient.putObject(PutObjectArgs.builder()
                .bucket(bucketName)
                .object(objectKey)
                .stream(new ByteArrayInputStream(content), content.length, -1)
                .contentType(mimeType)
                .build());
        } catch (Exception e) {
            throw new BizException(500, "MinIO文件对象写入失败");
        }
    }

    @Override
    public void deleteObject(String bucketName, String objectKey) {
        try {
            minioClient.removeObject(RemoveObjectArgs.builder()
                .bucket(bucketName)
                .object(objectKey)
                .build());
        } catch (Exception e) {
            throw new BizException(500, "MinIO文件清理失败");
        }
    }

    @Override
    public long usableFreeBytes() {
        return Long.MAX_VALUE;
    }
}
