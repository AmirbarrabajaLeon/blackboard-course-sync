import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type {
  BbChildrenResponse,
  BbContentNode,
  CourseMeta,
  DownloadResult,
  SessionConfig,
} from "./types.ts";
import { resolveDownloadFilename, type AttemptWriter } from "./writer.ts";

/**
 * Fatal session authentication/authorization error raised on T1 API endpoints (HTTP 401/403).
 */
export class AuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

class MaxSizeExceededError extends Error {
  constructor(limitBytes: number) {
    super(`File exceeds limit of ${limitBytes} bytes`);
    this.name = "MaxSizeExceededError";
  }
}

/**
 * HTTP client for Blackboard Ultra internal JSON APIs (T0, T1) and WebDAV streaming downloads (T2).
 */
export class BlackboardClient {
  private readonly session: SessionConfig;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;

  constructor(opts: { session: SessionConfig; maxBytes?: number; timeoutMs?: number }) {
    this.session = opts.session;
    this.maxBytes = opts.maxBytes ?? 200 * 1024 * 1024;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  private apiHeaders(): Record<string, string> {
    return {
      Cookie: this.session.cookie,
      Accept: "application/json",
      ...(this.session.xsrfToken ? { "x-blackboard-xsrf": this.session.xsrfToken } : {}),
    };
  }

  /**
   * T2 WebDAV requests send ONLY Cookie (never x-blackboard-xsrf);
   * Node fetch automatically strips Cookie on cross-origin 302 redirects to S3.
   */
  private downloadHeaders(): Record<string, string> {
    return {
      Cookie: this.session.cookie,
    };
  }

  /**
   * T0 (best-effort): retrieve course displayName and academic code without failing the run.
   */
  async fetchCourseMeta(): Promise<CourseMeta> {
    const fallback: CourseMeta = {
      internalId: this.session.courseId,
      courseName: this.session.courseId,
    };

    const url = `${this.session.baseUrl}/learn/api/v1/courses/${encodeURIComponent(this.session.courseId)}`;

    try {
      const res = await fetch(url, {
        method: "GET",
        headers: this.apiHeaders(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return fallback;

      const raw: unknown = await res.json();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return fallback;
      }

      const obj = raw as Record<string, unknown>;
      const internalId =
        typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : this.session.courseId;
      const academicCode =
        typeof obj.courseId === "string" && obj.courseId.trim()
          ? obj.courseId.trim()
          : typeof obj.displayId === "string" && obj.displayId.trim()
            ? obj.displayId.trim()
            : undefined;
      const courseName =
        typeof obj.displayName === "string" && obj.displayName.trim()
          ? obj.displayName.trim()
          : typeof obj.name === "string" && obj.name.trim()
            ? obj.name.trim()
            : internalId;

      return {
        internalId,
        courseName,
        ...(academicCode !== undefined ? { academicCode } : {}),
      };
    } catch {
      return fallback;
    }
  }

  /**
   * T1: paginated fetch of /contents/{nodeId}/children without @view=Summary truncation.
   */
  async listAllChildren(nodeId: string): Promise<BbContentNode[]> {
    const limit = 100;
    const maxPages = 500;
    const all: BbContentNode[] = [];
    let offset = 0;

    for (let page = 0; page < maxPages; page++) {
      const url =
        `${this.session.baseUrl}/learn/api/v1/courses/${encodeURIComponent(this.session.courseId)}` +
        `/contents/${encodeURIComponent(nodeId)}/children?limit=${limit}&offset=${offset}`;

      const res = await fetch(url, {
        method: "GET",
        headers: this.apiHeaders(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel();
        throw new AuthError(res.status, `Authentication failed (HTTP ${res.status})`);
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }

      const data = (await res.json()) as BbChildrenResponse;
      const results = Array.isArray(data.results) ? data.results : [];
      all.push(...results);

      if (results.length === 0) break;
      offset += results.length;

      const hasNextPage =
        typeof data.paging?.nextPage === "string" && data.paging.nextPage.trim() !== "";
      const hasMoreByCount =
        typeof data.paging?.count === "number" && offset < data.paging.count;

      if (!hasNextPage && !hasMoreByCount) break;
    }

    return all;
  }

  /**
   * T2: stream a /bbcswebdav/ resource to an isolated .part file and atomically rename on success.
   */
  async downloadToTempAndCommit(
    rawUrl: string,
    writer: AttemptWriter,
    targetRelDir: string,
    opts: { bbFileHint?: string; fallbackTitle: string },
  ): Promise<DownloadResult> {
    const abortController = new AbortController();
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = AbortSignal.any([abortController.signal, timeoutSignal]);

    let partPath: string | null = null;

    try {
      const downloadUrl = new URL(rawUrl, this.session.baseUrl).href;
      const res = await fetch(downloadUrl, {
        method: "GET",
        headers: this.downloadHeaders(),
        redirect: "follow",
        signal,
      });

      if (res.status === 403) {
        await res.body?.cancel();
        return { category: "omitidos", reason: "restricted_or_forbidden" };
      }
      if (!res.ok) {
        await res.body?.cancel();
        return { category: "fallidos", reason: `http_${res.status}` };
      }
      if (!res.body) {
        return { category: "fallidos", reason: "empty_response_body" };
      }

      const contentLengthHeader = res.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredSize = Number(contentLengthHeader);
        if (Number.isFinite(declaredSize) && declaredSize > this.maxBytes) {
          await res.body.cancel();
          return { category: "omitidos", reason: `exceeds_max_size_${this.maxBytes}` };
        }
      }

      partPath = await writer.createPartFilePath(targetRelDir);
      let totalBytes = 0;

      const byteCounter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          if (totalBytes + chunk.length > this.maxBytes) {
            const sizeErr = new MaxSizeExceededError(this.maxBytes);
            abortController.abort(sizeErr);
            callback(sizeErr);
            return;
          }
          totalBytes += chunk.length;
          callback(null, chunk);
        },
      });

      const webStream = res.body as unknown as NodeWebReadableStream<Uint8Array>;
      await pipeline(Readable.fromWeb(webStream), byteCounter, createWriteStream(partPath));

      if (totalBytes === 0) {
        await writer.cleanupPartFile(partPath);
        partPath = null;
        return { category: "fallidos", reason: "empty_file_0_bytes" };
      }

      const finalFilename = resolveDownloadFilename({
        contentDisposition: res.headers.get("content-disposition"),
        bbFileHint: opts.bbFileHint,
        finalUrl: res.url,
        sourceUrl: downloadUrl,
        fallbackTitle: opts.fallbackTitle,
        contentType: res.headers.get("content-type"),
      });

      const localPath = await writer.commitPartFile(partPath, targetRelDir, finalFilename);
      partPath = null;

      return {
        category: "descargados",
        localPath,
        bytes: totalBytes,
        filename: path.posix.basename(localPath),
      };
    } catch (err) {
      if (partPath) {
        await writer.cleanupPartFile(partPath);
      }

      if (
        err instanceof MaxSizeExceededError ||
        abortController.signal.reason instanceof MaxSizeExceededError
      ) {
        return { category: "omitidos", reason: `exceeds_max_size_${this.maxBytes}` };
      }

      if (
        (timeoutSignal.aborted &&
          timeoutSignal.reason instanceof Error &&
          timeoutSignal.reason.name === "TimeoutError") ||
        (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))
      ) {
        return { category: "fallidos", reason: "request_timeout" };
      }

      const errName = err instanceof Error ? err.name : "unknown";
      return { category: "fallidos", reason: `download_error:${errName}` };
    }
  }
}
