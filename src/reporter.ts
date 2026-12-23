import { ULTRA_DOCUMENT_BODY_TITLE } from "./parser.ts";
import { redactSecrets } from "./session.ts";
import type { AuditEntry, CourseMeta, ExportReport } from "./types.ts";
import type { AttemptWriter } from "./writer.ts";

function escapeMdCell(value: string | undefined): string {
  if (!value) return "—";
  return value.replace(/\|/g, "\\|").replace(/\r?\n+/g, " ").trim() || "—";
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Accumulates 100% of detected course items into mutually exclusive buckets and emits JSON/Markdown reports.
 */
export class AuditReporter {
  private readonly courseMeta: CourseMeta;
  private readonly attemptDirName: string;
  private readonly startedAt: string;
  private readonly secrets: { cookie?: string; xsrfToken?: string };
  private readonly entries: AuditEntry[];
  private abortedByAuthError: boolean;

  constructor(opts: {
    courseMeta: CourseMeta;
    attemptDirName: string;
    startedAt?: string;
    secrets?: { cookie?: string; xsrfToken?: string };
  }) {
    this.courseMeta = opts.courseMeta;
    this.attemptDirName = opts.attemptDirName;
    this.startedAt = opts.startedAt ?? new Date().toISOString();
    this.secrets = opts.secrets ?? {};
    this.entries = [];
    this.abortedByAuthError = false;
  }

  markAuthAbort(): void {
    this.abortedByAuthError = true;
  }

  add(entry: AuditEntry): void {
    const cleanTitle =
      !entry.title.trim() || entry.title.trim() === ULTRA_DOCUMENT_BODY_TITLE
        ? "Sin título"
        : entry.title.trim();

    const sanitized: AuditEntry = {
      category: entry.category,
      title: redactSecrets(cleanTitle, this.secrets),
      coursePath: redactSecrets(entry.coursePath, this.secrets),
      contentHandler: entry.contentHandler,
      ...(entry.localPath !== undefined ? { localPath: entry.localPath } : {}),
      ...(entry.sourceUrl !== undefined
        ? { sourceUrl: redactSecrets(entry.sourceUrl, this.secrets) }
        : {}),
      ...(entry.bytes !== undefined ? { bytes: entry.bytes } : {}),
      ...(entry.meta !== undefined ? { meta: { ...entry.meta } } : {}),
      ...(entry.reason !== undefined
        ? { reason: redactSecrets(entry.reason, this.secrets) }
        : {}),
    };

    this.entries.push(sanitized);
  }

  getDownloadedEntries(): Array<{ index: number; entry: Readonly<AuditEntry> }> {
    const result: Array<{ index: number; entry: Readonly<AuditEntry> }> = [];
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      if (entry.category === "descargados") {
        result.push({ index: i, entry });
      }
    }
    return result;
  }

  consolidateDownloadedEntry(
    index: number,
    update: { kind: "relocate"; localPath: string } | { kind: "omit"; reason: string },
  ): void {
    const existing = this.entries[index];
    if (!existing || existing.category !== "descargados") {
      return;
    }

    if (update.kind === "relocate") {
      this.entries[index] = {
        ...existing,
        localPath: update.localPath,
      };
      return;
    }

    const { localPath: _removedPath, bytes: _removedBytes, ...rest } = existing;
    this.entries[index] = {
      ...rest,
      category: "omitidos",
      reason: redactSecrets(update.reason, this.secrets),
    };
  }

  buildReport(finishedAt = new Date().toISOString()): ExportReport {
    const descargados: AuditEntry[] = [];
    const links_externos: AuditEntry[] = [];
    const omitidos: AuditEntry[] = [];
    const fallidos: AuditEntry[] = [];

    for (const entry of this.entries) {
      if (entry.category === "descargados") descargados.push(entry);
      else if (entry.category === "links_externos") links_externos.push(entry);
      else if (entry.category === "omitidos") omitidos.push(entry);
      else fallidos.push(entry);
    }

    const detected = this.entries.length;
    const classified =
      descargados.length + links_externos.length + omitidos.length + fallidos.length;
    const coveragePercent =
      detected === 0 ? 100 : Math.round((classified / detected) * 10000) / 100;

    return {
      course: this.courseMeta,
      attemptDir: this.attemptDirName,
      startedAt: this.startedAt,
      finishedAt,
      abortedByAuthError: this.abortedByAuthError,
      totals: {
        detected,
        descargados: descargados.length,
        links_externos: links_externos.length,
        omitidos: omitidos.length,
        fallidos: fallidos.length,
        coveragePercent,
      },
      descargados,
      links_externos,
      omitidos,
      fallidos,
    };
  }

  renderMarkdown(report: ExportReport): string {
    const lines: string[] = [];

    lines.push(`# Reporte de Extracción — ${escapeMdCell(report.course.courseName)}`);
    lines.push("");
    if (report.course.academicCode) {
      lines.push(`- **Código académico:** \`${escapeMdCell(report.course.academicCode)}\``);
    }
    lines.push(`- **ID interno:** \`${escapeMdCell(report.course.internalId)}\``);
    lines.push(`- **Intento:** \`${escapeMdCell(report.attemptDir)}\``);
    lines.push(`- **Inicio:** ${report.startedAt}`);
    lines.push(`- **Fin:** ${report.finishedAt}`);
    lines.push("");

    if (report.abortedByAuthError) {
      lines.push(
        "> **AVISO:** La ejecución fue abortada por error de autenticación (`HTTP 401/403` en la API del curso). Los resultados siguientes reflejan el progreso parcial previo al corte.",
      );
      lines.push("");
    }

    lines.push("## Resumen de Auditoría (`M-01`)");
    lines.push("");
    lines.push("| Métrica | Cantidad |");
    lines.push("| :--- | ---: |");
    lines.push(`| Detectados totales | ${report.totals.detected} |`);
    lines.push(`| Descargados | ${report.totals.descargados} |`);
    lines.push(`| Links externos (\`.url\`) | ${report.totals.links_externos} |`);
    lines.push(`| Omitidos | ${report.totals.omitidos} |`);
    lines.push(`| Fallidos | ${report.totals.fallidos} |`);
    lines.push(`| Cobertura de clasificación | ${report.totals.coveragePercent}% |`);
    lines.push("");

    const consolidatedPrefix = "repeated_image_consolidated:";
    const consolidatedTargets = new Set<string>();
    let consolidatedCount = 0;
    for (const entry of report.omitidos) {
      if (entry.reason?.startsWith(consolidatedPrefix)) {
        consolidatedCount++;
        consolidatedTargets.add(entry.reason.slice(consolidatedPrefix.length));
      }
    }
    if (consolidatedCount > 0) {
      const copiesLabel =
        consolidatedCount === 1 ? "1 copia repetida removida" : `${consolidatedCount} copias repetidas removidas`;
      const uniqueCount = consolidatedTargets.size;
      const uniqueLabel = uniqueCount === 1 ? "1 única preservada" : `${uniqueCount} únicas preservadas`;
      lines.push(
        `> *Consolidación de imágenes: ${copiesLabel} (${uniqueLabel} en \`_repeated_images/\`).*`,
      );
      lines.push("");
    }

    lines.push("## Descargados");
    lines.push("");
    if (report.descargados.length === 0) {
      lines.push("_Sin archivos descargados en este intento._");
    } else {
      lines.push("| Título | Ruta en curso | Archivo local | Tamaño |");
      lines.push("| :--- | :--- | :--- | ---: |");
      for (const e of report.descargados) {
        lines.push(
          `| ${escapeMdCell(e.title)} | ${escapeMdCell(e.coursePath)} | \`${escapeMdCell(e.localPath)}\` | ${formatBytes(e.bytes)} |`,
        );
      }
    }
    lines.push("");

    lines.push("## Links Externos");
    lines.push("");
    if (report.links_externos.length === 0) {
      lines.push("_Sin links externos registrados en este intento._");
    } else {
      lines.push("| Título | Ruta en curso | Acceso `.url` | Destino |");
      lines.push("| :--- | :--- | :--- | :--- |");
      for (const e of report.links_externos) {
        lines.push(
          `| ${escapeMdCell(e.title)} | ${escapeMdCell(e.coursePath)} | \`${escapeMdCell(e.localPath)}\` | ${escapeMdCell(e.sourceUrl)} |`,
        );
      }
    }
    lines.push("");

    lines.push("## Omitidos");
    lines.push("");
    if (report.omitidos.length === 0) {
      lines.push("_Sin elementos omitidos en este intento._");
    } else {
      lines.push("| Título | Ruta en curso | Handler | Motivo |");
      lines.push("| :--- | :--- | :--- | :--- |");
      for (const e of report.omitidos) {
        lines.push(
          `| ${escapeMdCell(e.title)} | ${escapeMdCell(e.coursePath)} | \`${escapeMdCell(e.contentHandler)}\` | \`${escapeMdCell(e.reason)}\` |`,
        );
      }
    }
    lines.push("");

    lines.push("## Fallidos");
    lines.push("");
    if (report.fallidos.length === 0) {
      lines.push("_Sin errores en este intento._");
    } else {
      lines.push("| Título | Ruta en curso | Handler | Motivo |");
      lines.push("| :--- | :--- | :--- | :--- |");
      for (const e of report.fallidos) {
        lines.push(
          `| ${escapeMdCell(e.title)} | ${escapeMdCell(e.coursePath)} | \`${escapeMdCell(e.contentHandler)}\` | \`${escapeMdCell(e.reason)}\` |`,
        );
      }
    }
    lines.push("");

    return lines.join("\n");
  }

  async writeReports(
    writer: AttemptWriter,
  ): Promise<{ jsonPath: string; mdPath: string; report: ExportReport }> {
    const report = this.buildReport();
    const rawJson = redactSecrets(JSON.stringify(report, null, 2) + "\n", this.secrets);
    const rawMd = redactSecrets(this.renderMarkdown(report), this.secrets);

    const jsonPath = await writer.writeTextFile("_export_report.json", rawJson);
    const mdPath = await writer.writeTextFile("_export_report.md", rawMd);

    return { jsonPath, mdPath, report };
  }
}
