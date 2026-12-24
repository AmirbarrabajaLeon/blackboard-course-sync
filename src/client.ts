import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type {
  AuthSession,
  BbChildrenResponse,
  BbContentNode,
  BbPaging,
  CourseMeta,
  DownloadResult,
  EnrolledCourse,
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

function buildApiHeaders(auth: AuthSession): Record<string, string> {
  return {
    Cookie: auth.cookie,
    Accept: "application/json",
    ...(auth.xsrfToken ? { "x-blackboard-xsrf": auth.xsrfToken } : {}),
  };
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

/**
 * T0b: paginated fetch of enrolled courses via /learn/api/v1/users/me/memberships.
 */
export async function listEnrolledCourses(
  auth: AuthSession,
  opts?: { timeoutMs?: number },
): Promise<EnrolledCourse[]> {
  const limit = 200;
  const maxPages = 50;
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const byId = new Map<string, EnrolledCourse>();
  let offset = 0;

  for (let page = 0; page < maxPages; page++) {
    const url = `${auth.baseUrl}/learn/api/v1/users/me/memberships?expand=course&limit=${limit}&offset=${offset}`;

    const res = await fetch(url, {
      method: "GET",
      headers: buildApiHeaders(auth),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new AuthError(res.status, `Authentication failed (HTTP ${res.status})`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }

    const raw: unknown = await res.json();
    const obj = asRecord(raw);
    const results = Array.isArray(obj?.results) ? obj.results : [];
    const paging = asRecord(obj?.paging) as BbPaging | undefined;

    for (const item of results) {
      const entry = asRecord(item);
      if (!entry) continue;

      const course = asRecord(entry.course);
      const internalId = nonEmptyString(entry.courseId) ?? nonEmptyString(course?.id);
      if (!internalId || byId.has(internalId)) continue;

      const courseName =
        nonEmptyString(course?.displayName) ?? nonEmptyString(course?.name) ?? internalId;
      const academicCode =
        nonEmptyString(course?.courseId) ?? nonEmptyString(course?.displayId);
      const term = asRecord(course?.term);
      const termName = nonEmptyString(term?.name);

      byId.set(internalId, {
        internalId,
        courseName,
        ...(academicCode !== undefined ? { academicCode } : {}),
        ...(termName !== undefined ? { termName } : {}),
        isAvailable: typeof entry.isAvailable === "boolean" ? entry.isAvailable : true,
        isClosed: typeof course?.isClosed === "boolean" ? course.isClosed : false,
        isOrganization:
          typeof course?.isOrganization === "boolean" ? course.isOrganization : false,
      });
    }

    if (results.length === 0) break;
    offset += results.length;

    const hasNextPage =
      typeof paging?.nextPage === "string" && paging.nextPage.trim() !== "";
    const hasMoreByCount =
      typeof paging?.count === "number" && offset < paging.count;

    if (!hasNextPage && !hasMoreByCount) break;
  }

  return Array.from(byId.values()).sort((a, b) => {
    const aActive = a.isAvailable && !a.isClosed ? 0 : 1;
    const bActive = b.isAvailable && !b.isClosed ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return a.courseName.localeCompare(b.courseName, "es", { sensitivity: "base" });
  });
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
    return buildApiHeaders(this.session);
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
    opts: {
      bbFileHint?: string;
      fallbackTitle: string;
      onTransfer?: (name: string, bytes: number, total?: number) => void;
    },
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

      const finalFilename = resolveDownloadFilename({
        contentDisposition: res.headers.get("content-disposition"),
        bbFileHint: opts.bbFileHint,
        finalUrl: res.url,
        sourceUrl: downloadUrl,
        fallbackTitle: opts.fallbackTitle,
        contentType: res.headers.get("content-type"),
      });

      // Fetch decodes compressed bodies, so their wire length is not comparable.
      const length = Number(contentLengthHeader);
      const expected = !res.headers.has("content-encoding") && Number.isSafeInteger(length) && length > 0
        ? length
        : undefined;
      let lastUpdate = -Infinity;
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
          if (opts.onTransfer && totalBytes !== expected) {
            const now = performance.now();
            if (now - lastUpdate >= 100) {
              opts.onTransfer(finalFilename, totalBytes, expected);
              lastUpdate = now;
            }
          }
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

      const localPath = await writer.commitPartFile(partPath, targetRelDir, finalFilename);
      partPath = null;
      opts.onTransfer?.(finalFilename, totalBytes, totalBytes);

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
