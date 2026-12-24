import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import { AuthError, listEnrolledCourses } from "./client.ts";
import { CourseProgress } from "./progress.ts";
import { exportSingleCourse } from "./runner.ts";
import { loadCurlInput, parseCurlAuth, redactSecrets } from "./session.ts";
import type { AuthSession, CliOptions, EnrolledCourse } from "./types.ts";
import { expandUserPath } from "./writer.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_OUT_DIR = path.join(os.tmpdir(), "bb-export");
const DEFAULT_CURL_FILE = path.join(os.tmpdir(), "bb.curl");

export interface ClipboardReader {
  cmd: string;
  args: string[];
  label: string;
}

/**
 * Return platform-appropriate clipboard reader commands in priority order.
 */
export function getClipboardCandidates(platform: NodeJS.Platform = process.platform): ClipboardReader[] {
  if (platform === "win32") {
    return [
      { cmd: "pwsh.exe", args: ["-NoProfile", "-Command", "Get-Clipboard"], label: "pwsh" },
      {
        cmd: "powershell.exe",
        args: ["-NoProfile", "-Command", "Get-Clipboard"],
        label: "PowerShell",
      },
    ];
  }
  if (platform === "darwin") {
    return [{ cmd: "pbpaste", args: [], label: "pbpaste" }];
  }
  return [
    { cmd: "wl-paste", args: [], label: "wl-paste" },
    { cmd: "xclip", args: ["-o", "-selection", "clipboard"], label: "xclip" },
    { cmd: "xsel", args: ["-ob"], label: "xsel" },
  ];
}

async function findExecutableInPath(cmd: string): Promise<string | undefined> {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep checking remaining PATH directories
    }
  }
  return undefined;
}

async function detectClipboardReader(): Promise<ClipboardReader | undefined> {
  for (const candidate of getClipboardCandidates()) {
    const found = await findExecutableInPath(candidate.cmd);
    if (found) return candidate;
  }
  return undefined;
}

async function readClipboardText(reader: ClipboardReader): Promise<string> {
  const { stdout } = await execFileAsync(reader.cmd, reader.args, {
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

function formatXsrfStatus(auth: AuthSession): string {
  if (!auth.xsrfToken) return "no presente";
  return auth.xsrfSource === "header" ? "✓ (header)" : "✓ (auto)";
}

function formatCourseHint(course: EnrolledCourse): string | undefined {
  const parts: string[] = [];
  if (course.academicCode) parts.push(course.academicCode);
  if (course.termName) parts.push(course.termName);
  if (course.isClosed) parts.push("cerrado");
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatDuration(durationMs: number): string {
  const secs = durationMs / 1000;
  return secs < 10 ? `${secs.toFixed(1)}s` : `${Math.round(secs)}s`;
}

function cancelAndExit(): number {
  p.cancel("Operación cancelada.");
  return 0;
}

function printBanner(): void {
  const useColor = !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
  const accent = (text: string) => (useColor ? `\x1b[36m${text}\x1b[0m` : text);
  const dim = (text: string) => (useColor ? `\x1b[2m${text}\x1b[0m` : text);

  console.log("");
  console.log(`  ${accent("█▄▄ █▄▄ ▄▄ █▀ █▄█ █▄░█ █▀▀")}`);
  console.log(`  ${accent("█▄█ █▄█ ░░ ▄█ ░█░ █░▀█ █▄▄")}  ${dim("v1.0.0")}`);
  console.log("");
}

/**
 * Interactive multi-course TUI wizard using @clack/prompts (runs strictly on real TTYs).
 */
export async function runInteractiveTui(initialOpts: CliOptions): Promise<number> {
  printBanner();
  p.intro("Blackboard Learn Ultra · Multi-Course Extractor");

  const clipboardReader = await detectClipboardReader();
  let auth: AuthSession | undefined;
  let courses: EnrolledCourse[] = [];
  let useInitialCurl = Boolean(initialOpts.curlPath);

  while (!auth) {
    let rawCurl: string;

    try {
      if (useInitialCurl && initialOpts.curlPath) {
        useInitialCurl = false;
        rawCurl = await loadCurlInput(initialOpts.curlPath);
      } else {
        let source: "clipboard" | "file" = "file";
        if (clipboardReader) {
          const picked = await p.select<"clipboard" | "file">({
            message: "¿De dónde leemos tu Copy as cURL?",
            options: [
              {
                value: "clipboard",
                label: "Leer del portapapeles (ya copié el cURL)",
                hint: `lee automáticamente lo último copiado vía ${clipboardReader.label} (100% en RAM)`,
              },
              {
                value: "file",
                label: "Leer desde archivo local",
                hint: `ej. ${DEFAULT_CURL_FILE}`,
              },
            ],
          });
          if (p.isCancel(picked)) return cancelAndExit();
          source = picked;
        } else {
          p.log.info(
            "No se detectó utilidad de portapapeles (wl-paste/xclip/xsel/pbpaste/powershell.exe); leyendo desde archivo.",
          );
        }

        if (source === "clipboard" && clipboardReader) {
          rawCurl = await readClipboardText(clipboardReader);
        } else {
          const filePath = await p.text({
            message: "Ruta al archivo con Copy as cURL",
            placeholder: DEFAULT_CURL_FILE,
            defaultValue: DEFAULT_CURL_FILE,
          });
          if (p.isCancel(filePath)) return cancelAndExit();
          rawCurl = await loadCurlInput(filePath.trim());
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      p.log.error(`No se pudo leer la entrada cURL: ${redactSecrets(msg)}`);
      const retry = await p.confirm({
        message: "¿Intentar cargar la sesión de nuevo?",
        initialValue: true,
      });
      if (p.isCancel(retry) || !retry) return cancelAndExit();
      continue;
    }

    let parsedAuth: AuthSession;
    try {
      parsedAuth = parseCurlAuth(rawCurl).auth;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      p.log.error(`Sesión inválida: ${redactSecrets(msg)}`);
      const retry = await p.confirm({
        message: "¿Intentar cargar otra sesión?",
        initialValue: true,
      });
      if (p.isCancel(retry) || !retry) return cancelAndExit();
      continue;
    }

    const s = p.spinner();
    s.start("Consultando tus cursos en Blackboard...");
    try {
      courses = await listEnrolledCourses(parsedAuth, { timeoutMs: initialOpts.timeoutMs });
      s.stop(`${courses.length} ${courses.length === 1 ? "curso encontrado" : "cursos encontrados"}`);
      auth = parsedAuth;
    } catch (err) {
      if (err instanceof AuthError) {
        s.stop(`Sesión rechazada o expirada (HTTP ${err.status}).`);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        s.stop(`Error al consultar cursos: ${redactSecrets(msg, parsedAuth)}`);
      }
      const retry = await p.confirm({
        message: "¿Cargar un Copy as cURL nuevo y reintentar?",
        initialValue: true,
      });
      if (p.isCancel(retry) || !retry) return cancelAndExit();
    }
  }

  let host = auth.baseUrl;
  try {
    host = new URL(auth.baseUrl).host;
  } catch {
    // Keep baseUrl as fallback label
  }

  p.log.success(
    `Sesión verificada: ${host} · Cookie: ✓ · XSRF: ${formatXsrfStatus(auth)} · ${courses.length} cursos`,
  );

  if (courses.length === 0) {
    p.log.warn("No se encontraron cursos matriculados para esta cuenta.");
    p.outro("Sin cursos para exportar.");
    return 0;
  }

  const selectedIds = await p.multiselect<string>({
    message: "Selecciona los cursos a exportar (Espacio para marcar, Enter para confirmar)",
    options: courses.map((course) => {
      const hint = formatCourseHint(course);
      return {
        value: course.internalId,
        label: course.courseName,
        ...(hint !== undefined ? { hint } : {}),
      };
    }),
    required: true,
  });
  if (p.isCancel(selectedIds)) return cancelAndExit();

  const selectedCourses = selectedIds
    .map((id) => courses.find((c) => c.internalId === id))
    .filter((c): c is EnrolledCourse => c !== undefined);

  let outDir = initialOpts.outDir;
  if (!outDir) {
    const outInput = await p.text({
      message: "Carpeta destino",
      placeholder: DEFAULT_OUT_DIR,
      defaultValue: DEFAULT_OUT_DIR,
    });
    if (p.isCancel(outInput)) return cancelAndExit();
    outDir = expandUserPath(outInput.trim() || DEFAULT_OUT_DIR);
  } else {
    outDir = expandUserPath(outDir);
  }

  const keepRepeatedImages = initialOpts.keepRepeatedImages;

  const summaryLines: string[] = [];
  let hadFatalError = false;
  let hadAuthAbort = false;

  for (let idx = 0; idx < selectedCourses.length; idx++) {
    const course = selectedCourses[idx]!;
    const prefix = `[${idx + 1}/${selectedCourses.length}]`;
    const s = p.spinner();
    let downloaded = 0;
    let links = 0;
    let failed = 0;
    let deduped = 0;

    const files = new CourseProgress();
    let title = `${prefix} ${course.courseName} — iniciando...`;
    const finish = (summary: string) => s.stop(files.render(summary, true));
    s.start(title);

    try {
      const result = await exportSingleCourse({
        session: {
          ...auth,
          courseId: course.internalId,
        },
        outDir,
        maxMb: initialOpts.maxMb,
        timeoutMs: initialOpts.timeoutMs,
        keepRepeatedImages,
        courseMetaHint: {
          internalId: course.internalId,
          courseName: course.courseName,
          ...(course.academicCode !== undefined ? { academicCode: course.academicCode } : {}),
        },
        onFileProgress: (file) => {
          files.update(file);
          s.message(files.render(title));
        },
        onProgress: (line) => {
          if (line.startsWith("[descargado]")) downloaded++;
          else if (line.startsWith("[link]")) links++;
          else if (line.startsWith("[fallido]")) failed++;
          else if (line.startsWith("[dedupe-img]")) deduped++;

          const parts = [`${downloaded} archivos`, `${links} links`];
          if (failed > 0) parts.push(`${failed} fallidos`);
          if (deduped > 0) parts.push(`${deduped} imgs consolidadas`);
          title = `${prefix} ${course.courseName} — ${parts.join(" · ")}...`;
          s.message(files.render(title));
        },
      });

      const t = result.report.totals;
      const elapsed = formatDuration(result.durationMs);
      const reportFile = path.join(result.attemptDir, result.mdPath);

      if (result.authFailed) {
        hadFatalError = true;
        hadAuthAbort = true;
        finish(`✖ ${prefix} ${course.courseName} — sesión expirada (HTTP 401/403)`);
        summaryLines.push(
          `✖ ${course.courseName}: abortado por autenticación (reporte parcial: ${reportFile})`,
        );
        p.log.error(
          "La sesión expiró durante la exportación. Renueva tu Copy as cURL antes de volver a ejecutar.",
        );
        break;
      }

      finish(
        `✔ ${prefix} ${course.courseName} — ${t.descargados} archivos · ${t.links_externos} links · ${t.omitidos} omitidos · ${t.fallidos} fallidos (${elapsed})`,
      );
      summaryLines.push(
        `✔ ${course.courseName} [M-01=${t.coveragePercent}%] — ${t.descargados} archivos · ${t.links_externos} links · ${t.omitidos} omitidos · ${t.fallidos} fallidos (${elapsed})\n  Reporte: ${reportFile}`,
      );
    } catch (err) {
      hadFatalError = true;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), auth);
      finish(`✖ ${prefix} ${course.courseName} — error: ${msg}`);
      summaryLines.push(`✖ ${course.courseName}: error inesperado (${msg})`);
    }
  }

  p.note(summaryLines.join("\n\n"), "Resumen de exportación");
  if (hadAuthAbort) {
    p.outro("Exportación interrumpida por error de autenticación.");
    return 1;
  }
  if (hadFatalError) {
    p.outro("Exportación finalizada con errores.");
    return 1;
  }

  p.outro("Exportación finalizada.");
  return 0;
}
