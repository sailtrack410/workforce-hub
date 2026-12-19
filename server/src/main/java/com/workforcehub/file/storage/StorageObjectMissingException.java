package com.workforcehub.file.storage;

import com.workforcehub.common.exception.BizException;

/** 存储已确认对象不存在，不包括超时、权限错误或服务中断。 */
public final class StorageObjectMissingException extends BizException {
    public StorageObjectMissingException() {
        super(404, "文件对象不存在");
    }
}
