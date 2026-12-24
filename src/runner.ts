import type { FileProgress } from "./progress.ts";
import path from "node:path";
import { AuthError, BlackboardClient } from "./client.ts";
import {
  classifyContentHandler,
  deriveExternalLinkName,
  extractBbFileInfo,
  extractExternalLinkUrl,
  extractRefsFromHtml,
  isBlackboardFile,
  normalizeExternalUrl,
  normalizeHttpUrl,
  resolveDisplayTitle,
} from "./parser.ts";
import { AuditReporter } from "./reporter.ts";
import type {
  AuditEntry,
  BbContentNode,
  CourseMeta,
  ExportReport,
  SessionConfig,
} from "./types.ts";
import {
  AttemptWriter,
  createCourseAttemptDir,
  formatIndex,
  isImageFilename,
  sanitizeSegment,
} from "./writer.ts";

export const DEFAULT_DEDUPE_IMAGE_MAX_BYTES = 512 * 1024;
export const DEFAULT_DEDUPE_IMAGE_MIN_COUNT = 3;
export const REPEATED_IMAGES_DIR = "_repeated_images";

export interface ExportSingleCourseOptions {
  onFileProgress?: (file: FileProgress | null) => void;
  session: SessionConfig;
  outDir: string;
  maxMb: number;
  timeoutMs: number;
  keepRepeatedImages: boolean;
  courseMetaHint?: CourseMeta;
  onProgress?: (line: string) => void;
}

export interface ExportSingleCourseResult {
  courseMeta: CourseMeta;
  attemptDir: string;
  jsonPath: string;
  mdPath: string;
  report: ExportReport;
  authFailed: boolean;
  durationMs: number;
}

/**
 * Consolidate byte-identical small images repeated across the course into _repeated_images/,
 * preserving 1 copy so zero visual content is lost while eliminating decorative banner clutter.
 * Never touches non-image documents (PDF, DOCX, XLSX, etc.).
 */
async function consolidateRepeatedImages(opts: {
  writer: AttemptWriter;
  reporter: AuditReporter;
  minCount: number;
  maxBytes: number;
  onProgress?: (line: string) => void;
}): Promise<void> {
  const { writer, reporter, minCount, maxBytes, onProgress } = opts;
  const groups = new Map<string, Array<{ index: number; localPath: string }>>();

  for (const { index, entry } of reporter.getDownloadedEntries()) {
    if (!entry.localPath || entry.bytes === undefined) continue;
    if (entry.bytes > maxBytes || !isImageFilename(entry.localPath)) continue;

    const hash = await writer.hashFileSha256(entry.localPath);
    const list = groups.get(hash) ?? [];
    list.push({ index, localPath: entry.localPath });
    groups.set(hash, list);
  }

  for (const group of groups.values()) {
    if (group.length < minCount) continue;

    const first = group[0]!;
    const preservedPath = await writer.moveFile(
      first.localPath,
      REPEATED_IMAGES_DIR,
      path.posix.basename(first.localPath),
    );
    reporter.consolidateDownloadedEntry(first.index, {
      kind: "relocate",
      localPath: preservedPath,
    });

    for (const dup of group.slice(1)) {
      await writer.removeFileAndPruneEmptyDirs(dup.localPath);
      reporter.consolidateDownloadedEntry(dup.index, {
        kind: "omit",
        reason: `repeated_image_consolidated:${preservedPath}`,
      });
    }

    onProgress?.(`[dedupe-img] ${preservedPath} (${group.length} copias -> 1)`);
  }
}

/**
 * Execute dynamic DFS course crawl and populate AuditReporter with 100% item classification.
 */
export async function runCrawl(deps: {
  session: SessionConfig;
  client: BlackboardClient;
  writer: AttemptWriter;
  reporter: AuditReporter;
  courseMeta: CourseMeta;
  onFileProgress?: ExportSingleCourseOptions["onFileProgress"];
  dedupeImages?: boolean;
  dedupeImageMinCount?: number;
  dedupeImageMaxBytes?: number;
  onProgress?: (line: string) => void;
}): Promise<{ authFailed: boolean }> {
  const {
    session,
    client,
    writer,
    reporter,
    courseMeta,
    dedupeImages = true,
    dedupeImageMinCount = DEFAULT_DEDUPE_IMAGE_MIN_COUNT,
    dedupeImageMaxBytes = DEFAULT_DEDUPE_IMAGE_MAX_BYTES,
    onProgress,
  } = deps;
  const visitedContainers = new Set<string>();

  async function handleUrlResource(
    rawUrl: string,
    targetRelDir: string,
    coursePath: string,
    opts: {
      bbFileHint?: string;
      shortcutName: string;
      displayTitle: string;
      contentHandler: string;
      meta?: AuditEntry["meta"];
    },
  ): Promise<void> {
    if (isBlackboardFile(rawUrl, session.baseUrl)) {
      const result = await client.downloadToTempAndCommit(rawUrl, writer, targetRelDir, {
        bbFileHint: opts.bbFileHint,
        fallbackTitle: opts.displayTitle,
        onTransfer: deps.onFileProgress
          ? (name, bytes, total) => deps.onFileProgress?.({ name, bytes, total })
          : undefined,
      });
      deps.onFileProgress?.(null);

      if (result.category === "descargados") {
        onProgress?.(`[descargado] ${result.localPath}`);
        reporter.add({
          category: "descargados",
          title: result.filename,
          coursePath,
          localPath: result.localPath,
          sourceUrl: rawUrl,
          contentHandler: opts.contentHandler,
          bytes: result.bytes,
          meta: opts.meta,
        });
      } else {
        if (result.category === "fallidos") {
          onProgress?.(`[fallido] ${coursePath} (${result.reason})`);
        }
        reporter.add({
          category: result.category,
          title: opts.displayTitle,
          coursePath,
          sourceUrl: rawUrl,
          contentHandler: opts.contentHandler,
          meta: opts.meta,
          reason: result.reason,
        });
      }
      return;
    }

    const localPath = await writer.writeUrlShortcut(targetRelDir, opts.shortcutName, rawUrl);
    onProgress?.(`[link] ${localPath}`);
    reporter.add({
      category: "links_externos",
      title: opts.displayTitle,
      coursePath,
      localPath,
      sourceUrl: rawUrl,
      contentHandler: opts.contentHandler,
      meta: opts.meta,
    });
  }

  async function crawlContainer(
    nodeId: string,
    currentRelDir: string,
    currentCoursePath: string,
    parentTitle: string,
  ): Promise<void> {
    if (visitedContainers.has(nodeId)) {
      reporter.add({
        category: "omitidos",
        title: parentTitle,
        coursePath: currentCoursePath || "ROOT",
        contentHandler: "container",
        reason: "cycle_or_duplicate_container",
      });
      return;
    }
    visitedContainers.add(nodeId);

    let nodes: BbContentNode[];
    try {
      nodes = await client.listAllChildren(nodeId);
    } catch (err) {
      if (err instanceof AuthError) {
        reporter.markAuthAbort();
        reporter.add({
          category: "fallidos",
          title: parentTitle,
          coursePath: currentCoursePath || "ROOT",
          contentHandler: "container",
          reason: `auth_error_http_${err.status}`,
        });
        throw err;
      }

      const rawReason = err instanceof Error ? err.message : "container_fetch_error";
      reporter.add({
        category: "fallidos",
        title: parentTitle,
        coursePath: currentCoursePath || "ROOT",
        contentHandler: "container",
        reason: rawReason.slice(0, 160),
      });
      return;
    }

    if (nodes.length === 0) {
      reporter.add({
        category: "omitidos",
        title: parentTitle,
        coursePath: currentCoursePath || "ROOT",
        contentHandler: "container",
        reason: "empty_container",
      });
      return;
    }

    const uniqueNodes: BbContentNode[] = [];
    const seenNodeIds = new Set<string>();
    for (const n of nodes) {
      if (n.id && seenNodeIds.has(n.id)) continue;
      if (n.id) seenNodeIds.add(n.id);
      uniqueNodes.push(n);
    }

    const sorted = uniqueNodes.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const seenUrls = new Set<string>();

    for (const node of sorted) {
      const nodeTitle = resolveDisplayTitle(node.title, parentTitle);
      const nodeCoursePath = currentCoursePath
        ? `${currentCoursePath} / ${nodeTitle}`
        : nodeTitle;
      const action = classifyContentHandler(node.contentHandler);

      switch (action.kind) {
        case "container": {
          const seg = `${formatIndex(node.position)}_${sanitizeSegment(nodeTitle)}`;
          const subRelDir = currentRelDir ? `${currentRelDir}/${seg}` : seg;
          await crawlContainer(node.id, subRelDir, nodeCoursePath, nodeTitle);
          break;
        }

        case "document": {
          const extracted = extractRefsFromHtml(node.body?.rawText, session.baseUrl, seenUrls);
          if (extracted.refs.length === 0) {
            const reason =
              extracted.skippedDuplicates > 0
                ? "duplicate_url_in_container"
                : "text_only_deferred_mvp";
            reporter.add({
              category: "omitidos",
              title: parentTitle,
              coursePath: currentCoursePath || parentTitle,
              contentHandler: node.contentHandler,
              meta: { visibility: node.visibility },
              reason,
            });
            break;
          }

          for (const ref of extracted.refs) {
            const isBb = isBlackboardFile(ref.url, session.baseUrl);
            const fallbackName = isBb ? parentTitle : deriveExternalLinkName(ref.url, parentTitle);
            const displayTitle = ref.filenameHint || ref.linkLabel || fallbackName;
            const shortcutName = ref.linkLabel || ref.filenameHint || fallbackName;
            await handleUrlResource(ref.url, currentRelDir, currentCoursePath || parentTitle, {
              bbFileHint: ref.filenameHint,
              shortcutName,
              displayTitle,
              contentHandler: node.contentHandler,
              meta: { ...ref.meta, visibility: node.visibility },
            });
          }
          break;
        }

        case "file": {
          const fileInfo = extractBbFileInfo(node);
          if (!fileInfo) {
            reporter.add({
              category: "fallidos",
              title: nodeTitle,
              coursePath: nodeCoursePath,
              contentHandler: node.contentHandler,
              meta: { visibility: node.visibility },
              reason: "missing_bbfile_url",
            });
            break;
          }

          const normalizedHttp = normalizeHttpUrl(fileInfo.url, session.baseUrl);
          if (!normalizedHttp) {
            reporter.add({
              category: "omitidos",
              title: fileInfo.fileName || nodeTitle,
              coursePath: nodeCoursePath,
              contentHandler: node.contentHandler,
              meta: { visibility: node.visibility },
              reason: "non_http_url",
            });
            break;
          }

          if (seenUrls.has(normalizedHttp)) {
            reporter.add({
              category: "omitidos",
              title: fileInfo.fileName || nodeTitle,
              coursePath: nodeCoursePath,
              sourceUrl: normalizedHttp,
              contentHandler: node.contentHandler,
              meta: { visibility: node.visibility },
              reason: "duplicate_url_in_container",
            });
            break;
          }
          seenUrls.add(normalizedHttp);

          const displayTitle = fileInfo.fileName || nodeTitle;
          const bbType = fileInfo.associationMode
            ? fileInfo.associationMode.toLowerCase()
            : "file";
          await handleUrlResource(normalizedHttp, currentRelDir, nodeCoursePath, {
            bbFileHint: fileInfo.fileName,
            shortcutName: `${formatIndex(node.position)}_${displayTitle}`,
            displayTitle,
            contentHandler: node.contentHandler,
            meta: { bbType, visibility: node.visibility },
          });
          break;
        }

        case "externallink": {
          const rawUrl = extractExternalLinkUrl(node);
          if (!rawUrl) {
            reporter.add({
              category: "fallidos",
              title: nodeTitle,
              coursePath: nodeCoursePath,
              contentHandler: node.contentHandler,
              meta: { visibility: node.visibility },
              reason: "missing_externallink_url",
            });
            break;
          }

          const normalizedHttp = normalizeHttpUrl(rawUrl, session.baseUrl);
          if (!normalizedHttp) {
            reporter.add({
              category: "omitidos",
              title: nodeTitle,
              coursePath: nodeCoursePath,
              contentHandler: node.contentHandler,
              meta: { visibility: node.visibility },
              reason: "non_http_url",
            });
            break;
          }

          const finalUrl = isBlackboardFile(normalizedHttp, session.baseUrl)
            ? normalizedHttp
            : normalizeExternalUrl(normalizedHttp);

          await handleUrlResource(finalUrl, currentRelDir, nodeCoursePath, {
            shortcutName: `${formatIndex(node.position)}_${nodeTitle}`,
            displayTitle: nodeTitle,
            contentHandler: node.contentHandler,
            meta: { visibility: node.visibility },
          });
          break;
        }

        case "omit": {
          reporter.add({
            category: "omitidos",
            title: nodeTitle,
            coursePath: nodeCoursePath,
            contentHandler: node.contentHandler,
            meta: { visibility: node.visibility },
            reason: action.reason,
          });
          break;
        }
      }
    }
  }

  try {
    await crawlContainer("ROOT", "", "", courseMeta.courseName);
    if (dedupeImages) {
      await consolidateRepeatedImages({
        writer,
        reporter,
        minCount: dedupeImageMinCount,
        maxBytes: dedupeImageMaxBytes,
        onProgress,
      });
    }
    return { authFailed: false };
  } catch (err) {
    if (err instanceof AuthError) {
      return { authFailed: true };
    }
    throw err;
  }
}

/**
 * Shared single-course export pipeline used by both non-interactive CLI mode and interactive TUI mode.
 */
export async function exportSingleCourse(
  opts: ExportSingleCourseOptions,
): Promise<ExportSingleCourseResult> {
  const startedMs = Date.now();
  const client = new BlackboardClient({
    session: opts.session,
    maxBytes: Math.round(opts.maxMb * 1024 * 1024),
    timeoutMs: Math.round(opts.timeoutMs),
  });

  const courseMeta = opts.courseMetaHint ?? (await client.fetchCourseMeta());
  const attemptDir = await createCourseAttemptDir(opts.outDir, courseMeta.courseName);
  const writer = new AttemptWriter(attemptDir);
  const reporter = new AuditReporter({
    courseMeta,
    attemptDirName: path.basename(attemptDir),
    secrets: {
      cookie: opts.session.cookie,
      xsrfToken: opts.session.xsrfToken,
    },
  });

  const { authFailed } = await runCrawl({
    session: opts.session,
    client,
    writer,
    reporter,
    courseMeta,
    dedupeImages: !opts.keepRepeatedImages,
    onFileProgress: opts.onFileProgress,
    onProgress: opts.onProgress,
  });

  const { jsonPath, mdPath, report } = await reporter.writeReports(writer);
  const durationMs = Math.max(0, Date.now() - startedMs);

  return {
    courseMeta,
    attemptDir,
    jsonPath,
    mdPath,
    report,
    authFailed,
    durationMs,
  };
}
