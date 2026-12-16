package com.workforcehub.file.storage;

public interface StorageProvider {

    String providerCode();

    String defaultBucketName();

    StorageUploadTarget buildUploadTarget(String bucketName, String objectKey, String mimeType, int expireMinutes);

    void verifyObject(String bucketName, String objectKey, String expectedSha256, Long expectedSize);

    StorageObjectResource loadObject(String bucketName, String objectKey);

    /** 写入由服务端生成的小对象（如图片缩略图），同键覆盖 */
    void putObject(String bucketName, String objectKey, byte[] content, String mimeType);

    void deleteObject(String bucketName, String objectKey);

    long usableFreeBytes();
}
