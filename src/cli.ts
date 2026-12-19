import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AuthError, BlackboardClient } from "./client.ts";
import {
  classifyContentHandler,
  extractExternalLinkUrl,
  extractRefsFromHtml,
  isBlackboardFile,
  normalizeHttpUrl,
  resolveDisplayTitle,
} from "./parser.ts";
import { AuditReporter } from "./reporter.ts";
import { loadCurlInput, parseCurlSession, redactSecrets } from "./session.ts";
import type { AuditEntry, BbContentNode, CliOptions, CourseMeta, SessionConfig } from "./types.ts";
import { AttemptWriter, createAttemptDir, formatIndex, sanitizeSegment } from "./writer.ts";

const USAGE_TEXT = `Uso:
  node src/cli.ts --curl <archivo | -> --out <directorio> [opciones]

Opciones:
  --curl <ruta | ->     Ruta al archivo con Copy as cURL, o '-' para leer por stdin
  --out <dir>           Directorio padre donde se creará attempt_YYYYMMDD_HHmmss/
  --course-id <id>      ID interno del curso (_XXXXX_1), solo si no figura en la URL
  --max-mb <número>     Límite máximo por archivo descargado en MB (default: 200)
  --timeout-ms <ms>     Timeout por petición HTTP en milisegundos (default: 30000)
  -h, --help            Muestra esta ayuda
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
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const maxMb = Number(values["max-mb"]);
  const timeoutMs = Number(values["timeout-ms"]);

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
    help: false,
  };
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
  onProgress?: (line: string) => void;
}): Promise<{ authFailed: boolean }> {
  const { session, client, writer, reporter, courseMeta, onProgress } = deps;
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
            const displayTitle = ref.filenameHint || ref.linkLabel || parentTitle;
            const shortcutName = ref.linkLabel || ref.filenameHint || parentTitle;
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

          const normalized = normalizeHttpUrl(rawUrl, session.baseUrl);
          if (!normalized) {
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

          await handleUrlResource(normalized, currentRelDir, nodeCoursePath, {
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
