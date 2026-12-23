/**
 * Shared zero-logic type contracts for blackboard-course-sync.
 * Keeps module dependencies strictly unidirectional for Node 26 native type stripping.
 */

export interface AuthSession {
  baseUrl: string;
  cookie: string;
  xsrfToken?: string;
  xsrfSource?: "header" | "bbrouter";
}

export interface SessionConfig extends AuthSession {
  courseId: string;
}

export interface EnrolledCourse {
  internalId: string;
  courseName: string;
  academicCode?: string;
  termName?: string;
  isAvailable: boolean;
  isClosed: boolean;
  isOrganization: boolean;
}

export interface CourseMeta {
  internalId: string;
  academicCode?: string;
  courseName: string;
}

export interface BbPaging {
  limit?: number;
  offset?: number;
  count?: number;
  nextPage?: string;
}

export interface BbContentBody {
  rawText?: string;
  displayText?: string;
  webLocation?: string;
  fileLocation?: string;
}

export interface BbContentNode {
  id: string;
  parentId?: string;
  position?: number;
  title?: string;
  visibility?: string;
  contentHandler: string;
  contentDetail?: Record<string, unknown> | null;
  body?: BbContentBody | null;
}

export interface BbChildrenResponse {
  paging?: BbPaging;
  results: BbContentNode[];
}

export interface ExtractedRefMeta {
  bbType?: string;
  isDecorative?: boolean;
}

export interface ExtractedRef {
  url: string;
  filenameHint?: string;
  linkLabel?: string;
  meta?: ExtractedRefMeta;
}

export interface HtmlExtractionResult {
  refs: ExtractedRef[];
  skippedDuplicates: number;
}

export type HandlerAction =
  | { kind: "container" }
  | { kind: "document" }
  | { kind: "file" }
  | { kind: "externallink" }
  | { kind: "omit"; reason: string };

export type AuditCategory = "descargados" | "links_externos" | "omitidos" | "fallidos";

export interface AuditEntry {
  category: AuditCategory;
  title: string;
  coursePath: string;
  localPath?: string;
  sourceUrl?: string;
  contentHandler: string;
  bytes?: number;
  meta?: {
    bbType?: string;
    isDecorative?: boolean;
    visibility?: string;
  };
  reason?: string;
}

export type DownloadResult =
  | { category: "descargados"; localPath: string; bytes: number; filename: string }
  | { category: "omitidos"; reason: string }
  | { category: "fallidos"; reason: string };

export interface ExportReportTotals {
  detected: number;
  descargados: number;
  links_externos: number;
  omitidos: number;
  fallidos: number;
  coveragePercent: number;
}

export interface ExportReport {
  course: CourseMeta;
  attemptDir: string;
  startedAt: string;
  finishedAt: string;
  abortedByAuthError: boolean;
  totals: ExportReportTotals;
  descargados: AuditEntry[];
  links_externos: AuditEntry[];
  omitidos: AuditEntry[];
  fallidos: AuditEntry[];
}

export interface CliOptions {
  curlPath?: string;
  outDir?: string;
  courseId?: string;
  maxMb: number;
  timeoutMs: number;
  keepRepeatedImages: boolean;
  interactive: boolean;
  help: boolean;
}
