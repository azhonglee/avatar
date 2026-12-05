import crypto from "node:crypto";
import zlib from "node:zlib";
import { authenticatedHeaders, DEFAULT_ENDPOINTS, normalizeNativeId, parseJsonPreserveNativeIds, type WebEndpoints } from "./auth.ts";
import type { RecordingCookieJar } from "./cookies.ts";
import { DEFAULT_HTTP_TIMEOUT_MS, fetchWithJar, getHeader, WebHttpError } from "./http.ts";
import { MAX_WIRE_BYTES } from "./proto.ts";
import { WEB_APP_ID, WEB_SDK_VERSION, type WebResource } from "./wire.ts";

/**
 * Feishu personal Web native media (image / file) upload & bounded download client.
 * Wire contract:
 *   - Whole upload (< 4 MiB): POST /uni_api/upload/file (multipart/form-data)
 *   - Part upload (>= 4 MiB): POST /uni_api/upload/create -> /upload/part (with CRC32) -> /upload/complete
 *   - Bounded download: GET /uni_api/download/file?data=... (supports full download & verified Range chunks)
 */

export const MAX_MEDIA_BYTES = 8 * 1024 * 1024; // 8 MiB
export const UPLOAD_PART_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_IMAGE_PIXELS = 25_000_000;
const TRANSFER_BYTES_PER_SEC = 256 * 1024;

export interface ImageMetadata {
  format: "png" | "jpeg" | "gif";
  width: number;
  height: number;
  mime: string;
}

export interface DownloadRangeOptions {
  offset: number;
  limit: number;
  maxTotal?: number;
}

export interface DownloadRangeResult {
  data: Buffer;
  total: number;
  mime: string;
}

export class MediaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaValidationError";
  }
}

export class MediaSizeUnknownError extends Error {
  constructor(message = "消息媒体资源缺少有效的大小字段或超出上限，拒绝下载") {
    super(message);
    this.name = "MediaSizeUnknownError";
  }
}

export function validateMediaFilename(name: string): string {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.length > 255 ||
    name.trim() !== name ||
    /[/\\\x00-\x1f\x7f]/.test(name)
  ) {
    throw new MediaValidationError("媒体文件名不合法（不能为空、包含路径分隔符或控制字符）");
  }
  return name;
}

/**
 * 纯本地解析 PNG / JPEG / GIF 宽高与真实格式（零外部依赖），并强制校验像素数 <= 25,000,000。
 */
export function inspectImageMetadata(data: Buffer): ImageMetadata {
  if (data.length < 10) {
    throw new MediaValidationError("图片数据过短或格式不受支持（仅支持 PNG / JPEG / GIF）");
  }

  let format: ImageMetadata["format"] | undefined;
  let width = 0;
  let height = 0;

  // PNG: 8-byte signature + IHDR chunk
  if (
    data.length >= 24 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a &&
    data.toString("ascii", 12, 16) === "IHDR"
  ) {
    format = "png";
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
  } else if (
    // GIF87a / GIF89a
    data.length >= 10 &&
    (data.toString("ascii", 0, 6) === "GIF87a" || data.toString("ascii", 0, 6) === "GIF89a")
  ) {
    format = "gif";
    width = data.readUInt16LE(6);
    height = data.readUInt16LE(8);
  } else if (data[0] === 0xff && data[1] === 0xd8) {
    // JPEG: scan marker segments until SOF0..SOF15 (excluding DHT=0xC4, JPG=0xC8, DAC=0xCC)
    format = "jpeg";
    let offset = 2;
    while (offset + 4 <= data.length) {
      while (offset < data.length && data[offset] !== 0xff) offset++;
      while (offset < data.length && data[offset] === 0xff) offset++;
      if (offset >= data.length) break;
      const marker = data[offset++];
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone markers
      if (offset + 2 > data.length) break;
      const segLen = data.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > data.length) break;
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && segLen >= 7) {
        height = data.readUInt16BE(offset + 3);
        width = data.readUInt16BE(offset + 5);
        break;
      }
      offset += segLen;
    }
  }

  if (!format || width < 1 || height < 1) {
    throw new MediaValidationError("无效的图片文件（仅支持合法的 PNG / JPEG / GIF）");
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new MediaValidationError(`图片像素总数（${width}x${height}）超过上限（${MAX_IMAGE_PIXELS}）`);
  }
  return { format, width, height, mime: `image/${format}` };
}

export function validateUploadMedia(input: {
  kind: "image" | "file";
  name: string;
  data: Buffer;
}): WebResource {
  const name = validateMediaFilename(input.name);
  if (!Buffer.isBuffer(input.data) || input.data.length < 1 || input.data.length > MAX_MEDIA_BYTES) {
    throw new MediaValidationError(`媒体体积必须在 1..${MAX_MEDIA_BYTES} 字节之间`);
  }
  if (input.kind === "image") {
    const img = inspectImageMetadata(input.data);
    return { kind: "image", key: "", name, mime: img.mime, size: input.data.length };
  }
  return { kind: "file", key: "", name, mime: "application/octet-stream", size: input.data.length };
}

function resourceHeaders(
  jar: RecordingCookieJar,
  endpoints: WebEndpoints,
  targetUrl: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return authenticatedHeaders(jar, endpoints, targetUrl, {
    "X-Appid": WEB_APP_ID,
    "X-Source": "web",
    "X-Web-Version": WEB_SDK_VERSION,
    Origin: endpoints.messengerOrigin,
    Referer: `${endpoints.messengerOrigin}/`,
    ...extra,
  });
}

function transferTimeoutMs(sizeBytes: number, baseMs = DEFAULT_HTTP_TIMEOUT_MS): number {
  return baseMs + Math.ceil(Math.max(0, sizeBytes) / TRANSFER_BYTES_PER_SEC) * 1000;
}

function escapeMultipartFilename(name: string): string {
  return name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildMultipartBody(metadata: Record<string, unknown>, name: string, mime: string, data: Buffer): {
  boundary: string;
  body: Buffer;
} {
  const boundary = `----FeishuWebBoundary${crypto.randomBytes(12).toString("hex")}`;
  const metaJson = JSON.stringify(metadata);
  const safeName = escapeMultipartFilename(name);
  const mediaType = mime || "application/octet-stream";
  const prefix = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="data"\r\n\r\n` +
      `${metaJson}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${mediaType}\r\n\r\n`,
    "utf8",
  );
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return { boundary, body: Buffer.concat([prefix, data, suffix]) };
}

function decodeUploadedResource(raw: Buffer, expected: WebResource): WebResource {
  let parsed: { code?: number; file?: { file_key?: string; name?: string; size?: unknown } };
  try {
    parsed = parseJsonPreserveNativeIds<typeof parsed>(raw.toString("utf8"));
  } catch {
    throw new WebHttpError("http_error", "原生媒体上传响应不可解析");
  }
  const key = typeof parsed?.file?.file_key === "string" ? parsed.file.file_key.trim() : "";
  if (parsed?.code !== 0 || !key) {
    throw new WebHttpError("http_error", `原生媒体上传失败（code=${String(parsed?.code ?? "unknown")}）`);
  }
  if (parsed.file?.size !== undefined && parsed.file.size !== null) {
    const sizeStr = normalizeNativeId(parsed.file.size);
    const parsedSize = /^\d+$/.test(sizeStr) ? Number.parseInt(sizeStr, 10) : Number.NaN;
    if (!Number.isSafeInteger(parsedSize) || parsedSize !== expected.size) {
      throw new WebHttpError("http_error", "原生媒体上传后服务端返回的体积与本地不一致");
    }
  }
  if (typeof parsed.file?.name === "string" && parsed.file.name && parsed.file.name !== expected.name) {
    throw new WebHttpError("http_error", "原生媒体上传后服务端返回的文件名与本地不一致");
  }
  return { ...expected, key };
}

/**
 * 上传图片或文件到飞书个人 Web 原生文件服务（< 4 MiB 单次上传，>= 4 MiB 分片 + CRC32）。
 */
export async function uploadNativeResource(
  jar: RecordingCookieJar,
  endpoints: WebEndpoints,
  resource: WebResource,
  data: Buffer,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<WebResource> {
  const validated = validateUploadMedia({ kind: resource.kind, name: resource.name, data });
  if (resource.mime && /[\x00-\x1f\x7f]/.test(resource.mime)) {
    throw new MediaValidationError("媒体 MIME 类型包含非法控制字符");
  }
  const effective: WebResource = { ...validated, mime: resource.mime || validated.mime };
  const baseUrl = (endpoints.resourceBaseUrl ?? DEFAULT_ENDPOINTS.resourceBaseUrl!).replace(/\/+$/, "");
  const fileType = effective.kind === "image" ? 2 : 1;
  const metadata = {
    mime: effective.mime,
    name: effective.name,
    size: effective.size,
    mount_point: "im_file",
    file_type: fileType,
  };
  const timeoutMs = opts.timeoutMs ?? transferTimeoutMs(data.length);

  if (data.length < UPLOAD_PART_BYTES) {
    const url = `${baseUrl}/upload/file`;
    const { boundary, body } = buildMultipartBody(metadata, effective.name, effective.mime, data);
    const res = await fetchWithJar(jar, {
      method: "POST",
      url,
      headers: resourceHeaders(jar, endpoints, url, { "Content-Type": `multipart/form-data; boundary=${boundary}` }),
      body,
      timeoutMs,
      maxBytes: MAX_WIRE_BYTES,
      signal: opts.signal,
      allowInsecureHttp: endpoints.allowInsecureHttp,
      extraAllowedHosts: endpoints.extraAllowedHosts,
    });
    if (res.status === 401 || res.status === 403) {
      throw new WebHttpError("credential_denied", `原生媒体上传鉴权失败 (HTTP ${res.status})`, res.status);
    }
    if (res.status !== 200) {
      throw new WebHttpError("http_error", `原生媒体上传被拒绝 (HTTP ${res.status})`, res.status);
    }
    return decodeUploadedResource(res.body, effective);
  }

  // 分片上传 (>= 4 MiB): create -> part (with IEEE CRC32) -> complete
  const createUrl = `${baseUrl}/upload/create`;
  const createRes = await fetchWithJar(jar, {
    method: "POST",
    url: createUrl,
    headers: resourceHeaders(jar, endpoints, createUrl, { "Content-Type": "application/json" }),
    body: JSON.stringify(metadata),
    timeoutMs,
    maxBytes: MAX_WIRE_BYTES,
    signal: opts.signal,
    allowInsecureHttp: endpoints.allowInsecureHttp,
    extraAllowedHosts: endpoints.extraAllowedHosts,
  });
  if (createRes.status === 401 || createRes.status === 403) {
    throw new WebHttpError("credential_denied", `原生媒体分片初始化鉴权失败 (HTTP ${createRes.status})`, createRes.status);
  }
  if (createRes.status !== 200) {
    throw new WebHttpError("http_error", `原生媒体分片初始化失败 (HTTP ${createRes.status})`, createRes.status);
  }
  let uploadId = "";
  try {
    const parsed = JSON.parse(createRes.body.toString("utf8")) as { upload_id?: unknown };
    if (typeof parsed.upload_id === "string") uploadId = parsed.upload_id.trim();
  } catch {
    uploadId = "";
  }
  if (!uploadId) {
    throw new WebHttpError("http_error", "原生媒体分片初始化未返回 upload_id");
  }

  const checksums: Record<string, number> = {};
  const partUrl = `${baseUrl}/upload/part`;
  for (let offset = 0, partId = 1; offset < data.length; partId++) {
    const end = Math.min(offset + UPLOAD_PART_BYTES, data.length);
    const chunk = data.subarray(offset, end);
    const partMeta = { upload_id: uploadId, part: { part_id: partId, offset: end, size: chunk.length } };
    const { boundary, body } = buildMultipartBody(partMeta, effective.name, effective.mime, chunk);
    const partRes = await fetchWithJar(jar, {
      method: "POST",
      url: partUrl,
      headers: resourceHeaders(jar, endpoints, partUrl, { "Content-Type": `multipart/form-data; boundary=${boundary}` }),
      body,
      timeoutMs,
      maxBytes: MAX_WIRE_BYTES,
      signal: opts.signal,
      allowInsecureHttp: endpoints.allowInsecureHttp,
      extraAllowedHosts: endpoints.extraAllowedHosts,
    });
    if (partRes.status === 401 || partRes.status === 403) {
      throw new WebHttpError("credential_denied", `原生媒体分片上传鉴权失败 (HTTP ${partRes.status})`, partRes.status);
    }
    if (partRes.status !== 200) {
      throw new WebHttpError("http_error", `原生媒体分片 #${partId} 上传失败 (HTTP ${partRes.status})`, partRes.status);
    }
    if (partRes.body.length > 0) {
      let parsed: { code?: unknown };
      try {
        parsed = JSON.parse(partRes.body.toString("utf8")) as { code?: unknown };
      } catch {
        throw new WebHttpError("http_error", `原生媒体分片 #${partId} 响应不可解析`);
      }
      if (parsed.code !== 0) {
        throw new WebHttpError("http_error", `原生媒体分片 #${partId} 被服务端拒绝`);
      }
    }
    checksums[String(partId)] = zlib.crc32(chunk);
    offset = end;
  }

  const completeUrl = `${baseUrl}/upload/complete`;
  const completeRes = await fetchWithJar(jar, {
    method: "POST",
    url: completeUrl,
    headers: resourceHeaders(jar, endpoints, completeUrl, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      mime: effective.mime,
      name: effective.name,
      upload_id: uploadId,
      file_type: fileType,
      part_to_crc32: checksums,
    }),
    timeoutMs,
    maxBytes: MAX_WIRE_BYTES,
    signal: opts.signal,
    allowInsecureHttp: endpoints.allowInsecureHttp,
    extraAllowedHosts: endpoints.extraAllowedHosts,
  });
  if (completeRes.status === 401 || completeRes.status === 403) {
    throw new WebHttpError("credential_denied", `原生媒体分片合并鉴权失败 (HTTP ${completeRes.status})`, completeRes.status);
  }
  if (completeRes.status !== 200) {
    throw new WebHttpError("http_error", `原生媒体分片合并失败 (HTTP ${completeRes.status})`, completeRes.status);
  }
  return decodeUploadedResource(completeRes.body, effective);
}

/**
 * 在已核验的大小上限内整包下载原生媒体资源（固定协议端点，绝不接受调用方自定义 URL）。
 */
export async function downloadNativeResource(
  jar: RecordingCookieJar,
  endpoints: WebEndpoints,
  resource: Pick<WebResource, "key" | "size">,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Buffer> {
  if (!resource.key || !Number.isSafeInteger(resource.size) || resource.size <= 0 || resource.size > MAX_MEDIA_BYTES) {
    throw new MediaSizeUnknownError();
  }
  const baseUrl = (endpoints.resourceBaseUrl ?? DEFAULT_ENDPOINTS.resourceBaseUrl!).replace(/\/+$/, "");
  const queryData = encodeURIComponent(JSON.stringify({ file_key: resource.key, src: {} }));
  const url = `${baseUrl}/download/file?data=${queryData}`;
  const res = await fetchWithJar(jar, {
    method: "GET",
    url,
    headers: resourceHeaders(jar, endpoints, url),
    timeoutMs: opts.timeoutMs ?? transferTimeoutMs(resource.size),
    maxBytes: resource.size,
    signal: opts.signal,
    allowInsecureHttp: endpoints.allowInsecureHttp,
    extraAllowedHosts: endpoints.extraAllowedHosts,
  });
  if (res.status === 401 || res.status === 403) {
    throw new WebHttpError("credential_denied", `原生媒体下载鉴权失败 (HTTP ${res.status})`, res.status);
  }
  if (res.status !== 200) {
    throw new WebHttpError("http_error", `原生媒体下载失败 (HTTP ${res.status})`, res.status);
  }
  if (res.body.length !== resource.size) {
    throw new WebHttpError("http_error", `原生媒体下载字节数不匹配 (got=${res.body.length}, want=${resource.size})`);
  }
  return res.body;
}

/**
 * 按字节区间分块下载原生媒体（严格校验 HTTP 206 Content-Range 与边界）。
 */
export async function downloadNativeResourceRange(
  jar: RecordingCookieJar,
  endpoints: WebEndpoints,
  resource: Pick<WebResource, "key" | "mime">,
  range: DownloadRangeOptions,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DownloadRangeResult> {
  const maxTotal = range.maxTotal ?? MAX_MEDIA_BYTES;
  if (
    !resource.key ||
    !Number.isSafeInteger(range.offset) ||
    !Number.isSafeInteger(range.limit) ||
    !Number.isSafeInteger(maxTotal) ||
    range.offset < 0 ||
    range.limit < 1 ||
    maxTotal < 1 ||
    maxTotal > MAX_MEDIA_BYTES ||
    range.offset >= maxTotal
  ) {
    throw new MediaValidationError("媒体分块下载参数超出安全边界");
  }
  const last = Math.min(range.offset + range.limit, maxTotal) - 1;
  const baseUrl = (endpoints.resourceBaseUrl ?? DEFAULT_ENDPOINTS.resourceBaseUrl!).replace(/\/+$/, "");
  const queryData = encodeURIComponent(JSON.stringify({ file_key: resource.key, src: {} }));
  const url = `${baseUrl}/download/file?data=${queryData}`;
  const res = await fetchWithJar(jar, {
    method: "GET",
    url,
    headers: resourceHeaders(jar, endpoints, url, { Range: `bytes=${range.offset}-${last}` }),
    timeoutMs: opts.timeoutMs ?? transferTimeoutMs(range.limit),
    maxBytes: range.limit,
    signal: opts.signal,
    allowInsecureHttp: endpoints.allowInsecureHttp,
    extraAllowedHosts: endpoints.extraAllowedHosts,
  });
  if (res.status === 401 || res.status === 403) {
    throw new WebHttpError("credential_denied", `原生媒体分块下载鉴权失败 (HTTP ${res.status})`, res.status);
  }
  let first = 0;
  let end = 0;
  let total = 0;
  if (res.status === 200 && range.offset === 0) {
    first = 0;
    end = res.body.length - 1;
    total = res.body.length;
  } else if (res.status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(getHeader(res.headers, "content-range").trim());
    if (!m) {
      throw new WebHttpError("http_error", "媒体分块响应缺少合法的 Content-Range 头");
    }
    first = Number.parseInt(m[1], 10);
    end = Number.parseInt(m[2], 10);
    total = Number.parseInt(m[3], 10);
  } else {
    throw new WebHttpError("http_error", `原生媒体分块下载被拒绝 (HTTP ${res.status})`, res.status);
  }
  if (
    first !== range.offset ||
    end < first ||
    end > last ||
    end - first + 1 !== res.body.length ||
    total <= end ||
    total > maxTotal
  ) {
    throw new WebHttpError("http_error", "媒体分块响应范围越界或与请求不匹配");
  }
  const mime = resource.mime || getHeader(res.headers, "content-type") || "application/octet-stream";
  return { data: res.body, total, mime };
}
