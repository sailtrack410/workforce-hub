package com.workforcehub.file.storage;

import com.workforcehub.common.exception.BizException;
import com.workforcehub.common.exception.GlobalExceptionHandler;
import com.sun.net.httpserver.HttpServer;
import io.minio.GetObjectArgs;
import io.minio.GetObjectResponse;
import io.minio.MinioClient;
import io.minio.StatObjectArgs;
import io.minio.errors.ErrorResponseException;
import io.minio.messages.ErrorResponse;
import okhttp3.Headers;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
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
        when(client.getObject(any(GetObjectArgs.class))).thenThrow(new SocketTimeoutException("fixture timeout"));
        assertUnavailable();
    }

    @Test
    void missingLengthClosesObjectWhenTheMetadataHeadFails() throws Exception {
        InputStream stream = mock(InputStream.class);
        when(client.getObject(any(GetObjectArgs.class))).thenReturn(
            new GetObjectResponse(new Headers.Builder().build(), "fixture", "us-east-1", "image.png", stream));
        when(client.statObject(any(StatObjectArgs.class))).thenThrow(new ErrorResponseException(
            new ErrorResponse("NoSuchKey", "synthetic HEAD", "fixture", "image.png", "", "", ""), null, ""));

        assertUnavailable();

        verify(stream).close();
    }

    @Test
    void realSdkGetsXmlClassificationInsteadOfSynthesizingMissingKeyFromHead() throws Exception {
        AtomicInteger heads = new AtomicInteger();
        byte[] image = {1, 2, 3, 4};
        HttpServer origin = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        origin.createContext("/", exchange -> {
            try (exchange) {
                String key = exchange.getRequestURI().getPath().substring("/fixture/".length());
                if ("HEAD".equals(exchange.getRequestMethod())) {
                    heads.incrementAndGet();
                    exchange.getResponseHeaders().add("x-minio-error-code", "NoSuchBucket");
                    exchange.sendResponseHeaders(404, -1);
                    return;
                }
                if ("exists.png".equals(key)) {
                    exchange.sendResponseHeaders(200, image.length);
                    exchange.getResponseBody().write(image);
                    return;
                }
                if ("no-body.png".equals(key)) {
                    exchange.getResponseHeaders().add("x-minio-error-code", "NoSuchBucket");
                    exchange.sendResponseHeaders(404, -1);
                    return;
                }
                String code = switch (key) {
                    case "missing.png", "conflicting.png" -> "NoSuchKey";
                    case "bucket.png" -> "NoSuchBucket";
                    case "denied.png" -> "AccessDenied";
                    case "wrong-region.png" -> "AuthorizationHeaderMalformed";
                    default -> "SlowDown";
                };
                int status = switch (code) {
                    case "AccessDenied" -> 403;
                    case "AuthorizationHeaderMalformed" -> 400;
                    case "SlowDown" -> 503;
                    default -> 404;
                };
                byte[] body = ("<Error><Code>" + code + "</Code><Message>fixture</Message></Error>")
                    .getBytes(StandardCharsets.UTF_8);
                if ("conflicting.png".equals(key)) exchange.getResponseHeaders().add("x-minio-error-code", "NoSuchBucket");
                exchange.getResponseHeaders().add("Content-Type", "application/xml");
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        origin.start();
        try {
            String endpoint = "http://127.0.0.1:" + origin.getAddress().getPort();
            MinioClient probe = MinioClient.builder().endpoint(endpoint).region("us-east-1")
                .credentials("fixture-access", "fixture-secret").build();
            ErrorResponseException misleadingHead = assertThrows(ErrorResponseException.class, () ->
                probe.statObject(StatObjectArgs.builder().bucket("fixture").object("bucket.png").build()));
            assertEquals("NoSuchKey", misleadingHead.errorResponse().code(), "固定版本 SDK 会从无体 HEAD 合成错误");
            assertEquals("NoSuchBucket", misleadingHead.response().header("x-minio-error-code"));
            provider = new MinioStorageProvider(endpoint, "fixture-access", "fixture-secret", "fixture", "us-east-1");
            StorageObjectMissingException missing = assertThrows(StorageObjectMissingException.class,
                () -> provider.loadObject("fixture", "missing.png"));
            assertEquals(404, handler.handleBizException(missing).getStatusCode().value());
            for (String key : new String[]{"bucket.png", "no-body.png", "conflicting.png", "denied.png", "wrong-region.png", "slow.png"}) {
                BizException failure = assertThrows(BizException.class, () -> provider.loadObject("fixture", key), key);
                assertFalse(failure instanceof StorageObjectMissingException, key);
                assertEquals(503, handler.handleBizException(failure).getStatusCode().value(), key);
            }
            StorageObjectResource stored = provider.loadObject("fixture", "exists.png");
            assertEquals(4L, stored.size());
            try (InputStream stream = stored.resource().getInputStream()) {
                assertArrayEquals(image, stream.readAllBytes());
            }
            assertEquals(1, heads.get(), "只有用于复现错误分类的对照请求使用了 HEAD");
        } finally {
            origin.stop(0);
        }
    }

    private void failWith(String code) throws Exception {
        when(client.getObject(any(GetObjectArgs.class))).thenThrow(new ErrorResponseException(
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
