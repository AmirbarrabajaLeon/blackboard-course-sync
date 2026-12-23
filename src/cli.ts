import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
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
import { loadCurlInput, parseCurlSession, redactSecrets } from "./session.ts";
import type { AuditEntry, BbContentNode, CliOptions, CourseMeta, SessionConfig } from "./types.ts";
import {
  AttemptWriter,
  createAttemptDir,
  formatIndex,
  isImageFilename,
  sanitizeSegment,
} from "./writer.ts";

export const DEFAULT_DEDUPE_IMAGE_MAX_BYTES = 512 * 1024;
export const DEFAULT_DEDUPE_IMAGE_MIN_COUNT = 3;
export const REPEATED_IMAGES_DIR = "_repeated_images";

const USAGE_TEXT = `Uso:
  node src/cli.ts --curl <archivo | -> --out <directorio> [opciones]

Opciones:
  --curl <ruta | ->         Ruta al archivo con Copy as cURL, o '-' para leer por stdin
  --out <dir>               Directorio padre donde se creará attempt_YYYYMMDD_HHmmss/
  --course-id <id>          ID interno del curso (_XXXXX_1), solo si no figura en la URL
  --max-mb <número>         Límite máximo por archivo descargado en MB (default: 200)
  --timeout-ms <ms>         Timeout por petición HTTP en milisegundos (default: 30000)
  --keep-repeated-images    Conserva copias repetidas de imágenes en cada carpeta (desactiva consolidación SHA-256)
  -h, --help                Muestra esta ayuda
`;

/**
 * Parse and validate CLI arguments via node:util parseArgs.
 */
export function parseCliArgs(argv: string[]): CliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      curl: { type: "string" },
      out: { type: "string" },
      "course-id": { type: "string" },
      "max-mb": { type: "string", default: "200" },
      "timeout-ms": { type: "string", default: "30000" },
      "keep-repeated-images": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const maxMb = Number(values["max-mb"]);
  const timeoutMs = Number(values["timeout-ms"]);
  const keepRepeatedImages = Boolean(values["keep-repeated-images"]);

  if (!Number.isFinite(maxMb) || maxMb <= 0) {
    throw new Error(`El parámetro --max-mb debe ser un número positivo (recibido: ${values["max-mb"]}).`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `El parámetro --timeout-ms debe ser un número positivo (recibido: ${values["timeout-ms"]}).`,
    );
  }

  if (values.help) {
    return {
      curlPath: values.curl ?? "",
      outDir: values.out ?? "",
      ...(values["course-id"] !== undefined ? { courseId: values["course-id"] } : {}),
      maxMb,
      timeoutMs,
      keepRepeatedImages,
      help: true,
    };
  }

  if (!values.curl || !values.out) {
    throw new Error("Los parámetros --curl y --out son obligatorios. Usa --help para ver el formato.");
  }

  return {
    curlPath: values.curl,
    outDir: values.out,
    ...(values["course-id"] !== undefined ? { courseId: values["course-id"] } : {}),
    maxMb,
    timeoutMs,
    keepRepeatedImages,
    help: false,
  };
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
      });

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
 * CLI entrypoint returning exit code 0 on completion or 1 on usage/auth error.
 */
export async function main(argv = process.argv.slice(2)): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error("");
    console.error(USAGE_TEXT);
    return 1;
  }

  if (opts.help) {
    console.log(USAGE_TEXT);
    return 0;
  }

  let session: SessionConfig;
  try {
    const rawCurl = await loadCurlInput(opts.curlPath);
    session = parseCurlSession(rawCurl, opts.courseId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error de sesión/entrada: ${redactSecrets(msg)}`);
    return 1;
  }

  const client = new BlackboardClient({
    session,
    maxBytes: Math.round(opts.maxMb * 1024 * 1024),
    timeoutMs: Math.round(opts.timeoutMs),
  });

  const courseMeta = await client.fetchCourseMeta();
  const attemptDir = await createAttemptDir(opts.outDir);
  const writer = new AttemptWriter(attemptDir);
  const reporter = new AuditReporter({
    courseMeta,
    attemptDirName: path.basename(attemptDir),
    secrets: {
      cookie: session.cookie,
      xsrfToken: session.xsrfToken,
    },
  });

  const { authFailed } = await runCrawl({
    session,
    client,
    writer,
    reporter,
    courseMeta,
    dedupeImages: !opts.keepRepeatedImages,
    onProgress: (line) =>
      console.log(redactSecrets(line, { cookie: session.cookie, xsrfToken: session.xsrfToken })),
  });

  const { jsonPath, mdPath, report } = await reporter.writeReports(writer);

  console.log(`Curso: ${courseMeta.courseName} (${courseMeta.academicCode ?? courseMeta.internalId})`);
  console.log(`Intento: ${attemptDir}`);
  console.log(
    `Resumen [M-01=${report.totals.coveragePercent}%]: detectados=${report.totals.detected}, descargados=${report.totals.descargados}, links_externos=${report.totals.links_externos}, omitidos=${report.totals.omitidos}, fallidos=${report.totals.fallidos}`,
  );
  console.log(`Reportes: ${path.join(attemptDir, jsonPath)} | ${path.join(attemptDir, mdPath)}`);

  if (authFailed) {
    console.error("Ejecución abortada por error de autenticación (HTTP 401/403). Renueva tu Copy as cURL.");
    return 1;
  }

  return 0;
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("Error inesperado:", redactSecrets(msg));
      process.exitCode = 1;
    },
  );
}
