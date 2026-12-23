import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseContentDisposition, ULTRA_DOCUMENT_BODY_TITLE } from "./parser.ts";

const VALID_EXTENSION_PATTERN = /\.[a-z0-9]{1,10}$/i;
const VALID_EXTNAME_ONLY_PATTERN = /^\.[a-z0-9]{1,10}$/i;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);

function extractValidExtension(filename: string): string {
  const ext = path.posix.extname(filename);
  return VALID_EXTNAME_ONLY_PATTERN.test(ext) ? ext : "";
}

/**
 * Return true iff filename ends with a recognized image extension.
 */
export function isImageFilename(filename: string): boolean {
  const ext = extractValidExtension(filename).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

const MIME_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/zip": ".zip",
  "application/x-rar-compressed": ".rar",
  "application/vnd.rar": ".rar",
  "application/x-7z-compressed": ".7z",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "audio/mpeg": ".mp3",
};

/**
 * Format a numeric item position as a zero-padded two-digit index prefix.
 */
export function formatIndex(position: number | undefined): string {
  const safe = Number.isFinite(position) ? Math.max(0, Math.trunc(position!)) : 0;
  return String(safe).padStart(2, "0");
}

/**
 * Sanitize a single directory or filename segment across Linux/Windows filesystems.
 */
export function sanitizeSegment(name: string, fallback = "untitled", maxLen = 120): string {
  let clean = name
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/g, "")
    .trim();

  if (!clean || clean === "." || clean === "..") {
    return fallback;
  }

  if (clean.length > maxLen) {
    const ext = extractValidExtension(clean);
    if (ext && ext.length < maxLen) {
      const stem = clean.slice(0, maxLen - ext.length).trimEnd();
      clean = `${stem || fallback}${ext}`;
    } else {
      clean = clean.slice(0, maxLen).trimEnd();
    }
  }

  return clean || fallback;
}

/**
 * Ensure targetPath stays strictly inside rootDir, blocking path traversal escapes.
 */
export function assertWithinRoot(rootDir: string, targetPath: string): string {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Path traversal blocked: '${targetPath}' escapes '${root}'`);
  }
  return target;
}

/**
 * Map a MIME Content-Type header value to a canonical file extension.
 */
export function extensionFromContentType(contentType: string | null | undefined): string {
  if (!contentType) return "";
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_EXTENSIONS[mime] ?? "";
}

function extractFilenameFromUrl(urlStr: string | undefined): string | undefined {
  if (!urlStr) return undefined;
  try {
    const lastSeg = new URL(urlStr).pathname.split("/").pop() ?? "";
    let decodedSeg = lastSeg;
    try {
      decodedSeg = decodeURIComponent(lastSeg);
    } catch {
      // Keep raw URL segment if percent-encoding is malformed
    }
    if (VALID_EXTENSION_PATTERN.test(decodedSeg)) {
      return decodedSeg;
    }
  } catch {
    // Ignore malformed URL
  }
  return undefined;
}

/**
 * Resolve final sanitized download filename using priority:
 * 1) Content-Disposition, 2) data-bbfile hint, 3) finalUrl/sourceUrl pathname w/ ext, 4) fallbackTitle + Content-Type ext.
 */
export function resolveDownloadFilename(opts: {
  contentDisposition?: string | null;
  bbFileHint?: string;
  finalUrl?: string;
  sourceUrl: string;
  fallbackTitle: string;
  contentType?: string | null;
}): string {
  let rawCandidate: string | undefined;

  const cdName = parseContentDisposition(opts.contentDisposition);
  if (cdName) {
    rawCandidate = cdName;
  } else if (opts.bbFileHint?.trim()) {
    rawCandidate = opts.bbFileHint.trim();
  } else {
    rawCandidate =
      extractFilenameFromUrl(opts.finalUrl) ?? extractFilenameFromUrl(opts.sourceUrl);
  }

  if (!rawCandidate) {
    const cleanFallback = opts.fallbackTitle.trim();
    rawCandidate =
      cleanFallback && cleanFallback !== ULTRA_DOCUMENT_BODY_TITLE ? cleanFallback : "file";
  }

  const sanitized = sanitizeSegment(rawCandidate, "file");
  const ext = extractValidExtension(sanitized);
  if (!ext) {
    const inferredExt = extensionFromContentType(opts.contentType) || ".bin";
    return sanitizeSegment(`${sanitized}${inferredExt}`, "file.bin");
  }

  return sanitized;
}

/**
 * Normalize a user-supplied filesystem path: strips matching outer quotes (e.g. Windows
 * Explorer "Copy as path") and expands a leading '~', '~/', or '~\' against homeDir.
 */
export function expandUserPath(rawPath: string, homeDir = os.homedir()): string {
  let clean = rawPath.trim();
  if (
    clean.length >= 2 &&
    ((clean.startsWith('"') && clean.endsWith('"')) ||
      (clean.startsWith("'") && clean.endsWith("'")))
  ) {
    clean = clean.slice(1, -1).trim();
  }

  if (clean === "~") {
    return homeDir;
  }
  if (clean.startsWith("~/") || clean.startsWith("~\\")) {
    const rest = clean.slice(2);
    return rest ? path.join(homeDir, rest) : homeDir;
  }

  return clean;
}

/**
 * Create an isolated per-run attempt directory (attempt_YYYYMMDD_HHmmss).
 */
export async function createAttemptDir(outDir: string, now = new Date()): Promise<string> {
  const pad2 = (n: number): string => String(n).padStart(2, "0");
  const ts =
    `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_` +
    `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;

  const outAbs = path.resolve(expandUserPath(outDir));
  await mkdir(outAbs, { recursive: true });

  for (let suffix = 0; suffix < 1000; suffix++) {
    const name = suffix === 0 ? `attempt_${ts}` : `attempt_${ts}_${suffix}`;
    const candidate = path.join(outAbs, name);
    try {
      await access(candidate);
    } catch {
      await mkdir(candidate, { recursive: true });
      return candidate;
    }
  }

  throw new Error(`No se pudo crear un directorio de intento único en ${outAbs}`);
}

/**
 * Create a per-course isolated attempt directory: <outDir>/<courseName>/attempt_YYYYMMDD_HHmmss/.
 */
export async function createCourseAttemptDir(
  outDir: string,
  courseName: string,
  now = new Date(),
): Promise<string> {
  const outAbs = path.resolve(expandUserPath(outDir));
  const safeCourseDir = sanitizeSegment(courseName, "course", 100);
  const courseRootAbs = assertWithinRoot(outAbs, path.join(outAbs, safeCourseDir));
  return createAttemptDir(courseRootAbs, now);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Filesystem writer scoped strictly to a single attempt_YYYYMMDD_HHmmss directory.
 */
export class AttemptWriter {
  readonly attemptDir: string;

  constructor(attemptDir: string) {
    this.attemptDir = path.resolve(attemptDir);
  }

  private resolveRelDir(relDir: string): string {
    if (!relDir) return this.attemptDir;
    const rawSegments = relDir.split("/").filter((seg) => seg.length > 0);
    const safeSegments: string[] = [];
    for (const seg of rawSegments) {
      if (seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
        throw new Error(`Path traversal blocked in directory segment: '${seg}'`);
      }
      safeSegments.push(seg);
    }
    const target = path.join(this.attemptDir, ...safeSegments);
    return assertWithinRoot(this.attemptDir, target);
  }

  async ensureDir(relDir: string): Promise<string> {
    const dirAbs = this.resolveRelDir(relDir);
    await mkdir(dirAbs, { recursive: true });
    return dirAbs;
  }

  async createPartFilePath(relDir: string): Promise<string> {
    const dirAbs = await this.ensureDir(relDir);
    return assertWithinRoot(this.attemptDir, path.join(dirAbs, `.bb-sync-${randomUUID()}.part`));
  }

  private async resolveUniqueFilePath(dirAbs: string, filename: string): Promise<string> {
    const ext = extractValidExtension(filename);
    const stem = ext ? filename.slice(0, -ext.length) : filename;

    let candidate = assertWithinRoot(this.attemptDir, path.join(dirAbs, filename));
    if (!(await fileExists(candidate))) {
      return candidate;
    }

    for (let idx = 1; idx < 10_000; idx++) {
      const nextName = sanitizeSegment(`${stem} (${idx})${ext}`, `file_${idx}${ext}`, 140);
      candidate = assertWithinRoot(this.attemptDir, path.join(dirAbs, nextName));
      if (!(await fileExists(candidate))) {
        return candidate;
      }
    }

    throw new Error(`Demasiadas colisiones de nombre para '${filename}' en '${dirAbs}'`);
  }

  async commitPartFile(partAbsPath: string, relDir: string, desiredFilename: string): Promise<string> {
    const validatedPart = assertWithinRoot(this.attemptDir, partAbsPath);
    const dirAbs = await this.ensureDir(relDir);
    const safeName = sanitizeSegment(desiredFilename, "file.bin");
    const finalAbs = await this.resolveUniqueFilePath(dirAbs, safeName);
    await rename(validatedPart, finalAbs);
    return path.relative(this.attemptDir, finalAbs).split(path.sep).join("/");
  }

  async cleanupPartFile(partAbsPath: string): Promise<void> {
    try {
      const validated = assertWithinRoot(this.attemptDir, partAbsPath);
      await rm(validated, { force: true });
    } catch {
      // Best-effort temp file cleanup
    }
  }

  async writeUrlShortcut(relDir: string, baseName: string, targetUrl: string): Promise<string> {
    if (/[\r\n\0]/.test(targetUrl) || !/^https?:\/\//i.test(targetUrl)) {
      throw new Error("Invalid or unsafe URL for .url shortcut");
    }
    const dirAbs = await this.ensureDir(relDir);
    const stripped = baseName.replace(/\.url$/i, "");
    const safeBase = sanitizeSegment(stripped, "link", 110);
    const finalAbs = await this.resolveUniqueFilePath(dirAbs, `${safeBase}.url`);
    await writeFile(finalAbs, `[InternetShortcut]\nURL=${targetUrl}\n`, "utf8");
    return path.relative(this.attemptDir, finalAbs).split(path.sep).join("/");
  }

  private resolveRelFile(relPath: string): string {
    const rawSegments = relPath.split("/").filter((seg) => seg.length > 0);
    if (rawSegments.length === 0) {
      throw new Error(`Invalid relative file path: '${relPath}'`);
    }
    const safeSegments: string[] = [];
    for (const seg of rawSegments) {
      if (seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
        throw new Error(`Path traversal blocked in file segment: '${seg}'`);
      }
      safeSegments.push(seg);
    }
    const target = path.join(this.attemptDir, ...safeSegments);
    return assertWithinRoot(this.attemptDir, target);
  }

  private async pruneEmptyParents(startDirAbs: string): Promise<void> {
    let current = path.resolve(startDirAbs);
    while (current !== this.attemptDir && current.startsWith(this.attemptDir + path.sep)) {
      try {
        await rmdir(current);
      } catch {
        break;
      }
      current = path.dirname(current);
    }
  }

  async hashFileSha256(relPath: string): Promise<string> {
    const targetAbs = this.resolveRelFile(relPath);
    return new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      const stream = createReadStream(targetAbs);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.once("error", reject);
      stream.once("end", () => resolve(hash.digest("hex")));
    });
  }

  async moveFile(fromRelPath: string, toRelDir: string, desiredFilename: string): Promise<string> {
    const srcAbs = this.resolveRelFile(fromRelPath);
    const destDirAbs = await this.ensureDir(toRelDir);
    const safeName = sanitizeSegment(desiredFilename, "file.bin");
    const destAbs = await this.resolveUniqueFilePath(destDirAbs, safeName);
    await rename(srcAbs, destAbs);
    await this.pruneEmptyParents(path.dirname(srcAbs));
    return path.relative(this.attemptDir, destAbs).split(path.sep).join("/");
  }

  async removeFileAndPruneEmptyDirs(relPath: string): Promise<void> {
    const targetAbs = this.resolveRelFile(relPath);
    await rm(targetAbs, { force: true });
    await this.pruneEmptyParents(path.dirname(targetAbs));
  }

  async writeTextFile(filename: string, content: string): Promise<string> {
    const safeName = sanitizeSegment(filename, "report.txt", 140);
    const targetAbs = assertWithinRoot(this.attemptDir, path.join(this.attemptDir, safeName));
    await writeFile(targetAbs, content, "utf8");
    return path.relative(this.attemptDir, targetAbs).split(path.sep).join("/");
  }
}
