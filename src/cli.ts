#!/usr/bin/env node
import { formatProgress } from "./progress.ts";
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_DEDUPE_IMAGE_MAX_BYTES,
  DEFAULT_DEDUPE_IMAGE_MIN_COUNT,
  REPEATED_IMAGES_DIR,
  exportSingleCourse,
  runCrawl,
} from "./runner.ts";
import {
  loadCurlInput,
  parseCurlAuth,
  redactSecrets,
  validateCourseId,
} from "./session.ts";
import { runInteractiveTui } from "./tui.ts";
import type { CliOptions, SessionConfig } from "./types.ts";

export {
  DEFAULT_DEDUPE_IMAGE_MAX_BYTES,
  DEFAULT_DEDUPE_IMAGE_MIN_COUNT,
  REPEATED_IMAGES_DIR,
  runCrawl,
};

const USAGE_TEXT = `Uso:
  bb-sync                                                    (modo interactivo TUI en terminal)
  bb-sync --curl <archivo | -> --out <directorio> [opciones] (modo no-interactivo)

Opciones:
  -i, --interactive         Inicia el asistente interactivo multi-curso
  --curl <ruta | ->         Ruta al archivo con Copy as cURL, o '-' para leer por stdin
  --out <dir>               Directorio padre donde se creará <Curso>/attempt_YYYYMMDD_HHmmss/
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
      interactive: { type: "boolean", short: "i", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const maxMb = Number(values["max-mb"]);
  const timeoutMs = Number(values["timeout-ms"]);
  const keepRepeatedImages = Boolean(values["keep-repeated-images"]);
  const interactive = Boolean(values.interactive);

  if (!Number.isFinite(maxMb) || maxMb <= 0) {
    throw new Error(`El parámetro --max-mb debe ser un número positivo (recibido: ${values["max-mb"]}).`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `El parámetro --timeout-ms debe ser un número positivo (recibido: ${values["timeout-ms"]}).`,
    );
  }

  return {
    ...(values.curl !== undefined ? { curlPath: values.curl } : {}),
    ...(values.out !== undefined ? { outDir: values.out } : {}),
    ...(values["course-id"] !== undefined ? { courseId: values["course-id"] } : {}),
    maxMb,
    timeoutMs,
    keepRepeatedImages,
    interactive,
    help: Boolean(values.help),
  };
}

/**
 * Determine whether the CLI should print help, launch the interactive TUI, or run single-course mode.
 */
export function resolveExecutionMode(
  opts: CliOptions,
  isInteractiveTty: boolean,
): "help" | "tui" | "single" {
  if (opts.help) return "help";
  if (opts.interactive) return "tui";
  if (!opts.curlPath || !opts.outDir) {
    return isInteractiveTty ? "tui" : "single";
  }
  return "single";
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

  const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const mode = resolveExecutionMode(opts, isInteractiveTty);

  if (mode === "help") {
    console.log(USAGE_TEXT);
    return 0;
  }

  if (mode === "tui") {
    if (!isInteractiveTty) {
      console.error(
        "El modo interactivo requiere una terminal TTY. Usa --curl <ruta|-> --out <dir> [--course-id <_XXXXX_1>].",
      );
      return 1;
    }
    return runInteractiveTui(opts);
  }

  if (!opts.curlPath || !opts.outDir) {
    console.error("Los parámetros --curl y --out son obligatorios en modo no-interactivo.");
    console.error("");
    console.error(USAGE_TEXT);
    return 1;
  }

  let session: SessionConfig;
  try {
    const rawCurl = await loadCurlInput(opts.curlPath);
    const { auth, detectedCourseId } = parseCurlAuth(rawCurl);
    const courseId =
      opts.courseId !== undefined ? validateCourseId(opts.courseId) : detectedCourseId;

    if (!courseId) {
      if (isInteractiveTty) {
        return runInteractiveTui({ ...opts, interactive: true });
      }
      throw new Error(
        "No se pudo detectar el ID interno del curso (_XXXXX_1) en la URL del cURL. Usa --course-id <_XXXXX_1>.",
      );
    }

    session = { ...auth, courseId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error de sesión/entrada: ${redactSecrets(msg)}`);
    return 1;
  }

  const result = await exportSingleCourse({
    session,
    outDir: opts.outDir,
    maxMb: opts.maxMb,
    timeoutMs: opts.timeoutMs,
    keepRepeatedImages: opts.keepRepeatedImages,
    onFileProgress: process.stdout.isTTY && process.stderr.isTTY
      ? (file) => {
          process.stderr.cursorTo(0);
          process.stderr.clearLine(0);
          if (file) {
            const line = formatProgress(file.name, file.bytes, file.total);
            process.stderr.write(line.slice(0, Math.max(0, process.stderr.columns - 1)));
          }
        }
      : undefined,
    onProgress: (line) =>
      console.log(redactSecrets(line, { cookie: session.cookie, xsrfToken: session.xsrfToken })),
  });

  const { courseMeta, attemptDir, jsonPath, mdPath, report, authFailed } = result;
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

function resolveInvokedEntryPath(): string | undefined {
  const arg = process.argv[1];
  if (typeof arg !== "string" || arg === "") return undefined;
  try {
    return realpathSync(arg);
  } catch {
    return path.resolve(arg);
  }
}

const invokedPath = resolveInvokedEntryPath();
const isDirectExecution =
  invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href;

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
