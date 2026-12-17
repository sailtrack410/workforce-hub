package com.workforcehub.file.dto;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import lombok.Data;

@Data
public class CreateDownloadTicketRequest {

    @NotBlank(message = "下载类型不能为空")
    private String downloadType;

    @Size(max = 256, message = "下载原因不能超过256个字符")
    private String reason;

    /** 图片档位：THUMB 缩略图 / PREVIEW 预览图；缺省或 ORIGINAL 为原图 */
    @Size(max = 16, message = "图片档位不能超过16个字符")
    private String imageVariant;
}
