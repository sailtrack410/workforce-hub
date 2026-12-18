package com.workforcehub.file.storage;

import com.workforcehub.common.exception.BizException;
import com.workforcehub.common.exception.GlobalExceptionHandler;
import io.minio.MinioClient;
import io.minio.StatObjectArgs;
import io.minio.errors.ErrorResponseException;
import io.minio.messages.ErrorResponse;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.net.SocketTimeoutException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class MinioStorageProviderTest {

    private final MinioClient client = mock(MinioClient.class);
    private final GlobalExceptionHandler handler = new GlobalExceptionHandler();
    private MinioStorageProvider provider;

    @BeforeEach
    void setUp() {
        provider = new MinioStorageProvider("http://127.0.0.1:1", "fixture-access", "fixture-secret", "fixture", "us-east-1");
        ReflectionTestUtils.setField(provider, "minioClient", client);
    }

    @ParameterizedTest
    @ValueSource(strings = {"NoSuchKey", "NoSuchObject"})
    void onlyConfirmedMissingObjectsBecomeNotFound(String code) throws Exception {
        failWith(code);

        StorageObjectMissingException error = assertThrows(StorageObjectMissingException.class,
            () -> provider.loadObject("fixture", "image.png"));
        assertEquals(404, handler.handleBizException(error).getStatusCode().value());
    }

    @ParameterizedTest
    @ValueSource(strings = {"NoSuchBucket", "AccessDenied", "SlowDown", "ServiceUnavailable"})
    void storageFailuresAreUnavailableNotMissing(String code) throws Exception {
        failWith(code);
        assertUnavailable();
    }

    @Test
    void networkTimeoutIsUnavailableNotMissing() throws Exception {
        when(client.statObject(any(StatObjectArgs.class))).thenThrow(new SocketTimeoutException("fixture timeout"));
        assertUnavailable();
    }

    private void failWith(String code) throws Exception {
        when(client.statObject(any(StatObjectArgs.class))).thenThrow(new ErrorResponseException(
            new ErrorResponse(code, "fixture error", "fixture", "image.png", "", "", ""), null, ""));
    }

    private void assertUnavailable() {
        BizException error = assertThrows(BizException.class, () -> provider.loadObject("fixture", "image.png"));
        assertFalse(error instanceof StorageObjectMissingException);
        var response = handler.handleBizException(error);
        assertEquals(503, response.getStatusCode().value());
        assertEquals(100503, response.getBody().getCode());
    }
}
