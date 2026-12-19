import { parse } from "node-html-parser";
import type {
  BbContentNode,
  ExtractedRef,
  ExtractedRefMeta,
  HandlerAction,
  HtmlExtractionResult,
} from "./types.ts";

export const ULTRA_DOCUMENT_BODY_TITLE = "ultraDocumentBody";

const NON_HTTP_SCHEME_PATTERN = /^(?:mailto|tel|javascript|data|blob):/i;

interface BbFileMetadata {
  displayName?: unknown;
  linkName?: unknown;
  fileName?: unknown;
  render?: unknown;
  isDecorative?: unknown;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function parseBbFileAttribute(rawJson: string | undefined): BbFileMetadata | null {
  if (!rawJson) return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as BbFileMetadata;
    }
  } catch {
    // Ignore malformed data-bbfile attributes and rely on href / response headers
  }
  return null;
}

/**
 * Resolve a human-readable display title, never returning Blackboard's synthetic "ultraDocumentBody".
 */
export function resolveDisplayTitle(nodeTitle: string | undefined, parentTitle: string): string {
  const trimmed = nodeTitle?.trim() ?? "";
  if (!trimmed || trimmed === ULTRA_DOCUMENT_BODY_TITLE) {
    return parentTitle.trim() || "Sin título";
  }
  return trimmed;
}

/**
 * Normalize relative or absolute HTTP(S) URLs against baseUrl, rejecting fragments and non-HTTP schemes.
 */
export function normalizeHttpUrl(rawUrl: string | undefined, baseUrl: string): string | null {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("#") || NON_HTTP_SCHEME_PATTERN.test(trimmed)) {
    return null;
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.href;
  } catch {
    return null;
  }
}

/**
 * Return true iff rawUrl resolves to a hosted WebDAV file under baseUrl (/bbcswebdav/...).
 */
export function isBlackboardFile(rawUrl: string, baseUrl: string): boolean {
  try {
    const u = new URL(rawUrl, baseUrl);
    const base = new URL(baseUrl);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      u.origin === base.origin &&
      u.pathname.startsWith("/bbcswebdav/")
    );
  } catch {
    return false;
  }
}

/**
 * Map a Blackboard contentHandler string to its unified DFS dispatch action.
 */
export function classifyContentHandler(handler: string | undefined): HandlerAction {
  if (handler === "resource/x-bb-lesson" || handler === "resource/x-bb-folder") {
    return { kind: "container" };
  }
  if (handler === "resource/x-bb-document") {
    return { kind: "document" };
  }
  if (handler === "resource/x-bb-externallink") {
    return { kind: "externallink" };
  }
  if (handler === "resource/x-bb-asmt-test-link") {
    return { kind: "omit", reason: "assessment_not_downloadable" };
  }
  if (handler?.startsWith("resource/x-bb-bltiplacement-")) {
    return { kind: "omit", reason: "lti_tool_not_downloadable" };
  }
  return { kind: "omit", reason: `unsupported_handler:${handler || "unknown"}` };
}

/**
 * Extract the target URL from a resource/x-bb-externallink node without exposing sibling fields.
 */
export function extractExternalLinkUrl(node: BbContentNode): string | null {
  const detail = node.contentDetail?.["resource/x-bb-externallink"];
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return null;
  }
  const url = (detail as { url?: unknown }).url;
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  return trimmed || null;
}

/**
 * Extract unique HTTP/HTTPS references and Blackboard media from body.rawText HTML.
 * Uses .getAttribute() so HTML entities in href and data-bbfile are decoded automatically,
 * and always downloads href rather than potentially stale data-bbfile.resourceUrl.
 */
export function extractRefsFromHtml(
  rawHtml: string | undefined,
  baseUrl: string,
  seenUrls: Set<string>,
): HtmlExtractionResult {
  if (!rawHtml || rawHtml.trim() === "") {
    return { refs: [], skippedDuplicates: 0 };
  }

  const root = parse(rawHtml);
  const refs: ExtractedRef[] = [];
  let skippedDuplicates = 0;

  for (const anchor of root.querySelectorAll("a[href]")) {
    const resolved = normalizeHttpUrl(anchor.getAttribute("href"), baseUrl);
    if (!resolved) continue;

    if (seenUrls.has(resolved)) {
      skippedDuplicates++;
      continue;
    }
    seenUrls.add(resolved);

    const bbfile = parseBbFileAttribute(anchor.getAttribute("data-bbfile"));
    const filenameHint = firstNonEmptyString(
      bbfile?.displayName,
      bbfile?.linkName,
      bbfile?.fileName,
    );

    const rawTextContent = anchor.textContent.trim();
    const linkLabel =
      rawTextContent && !/^https?:\/\//i.test(rawTextContent) ? rawTextContent : undefined;

    const bbType =
      anchor.getAttribute("data-bbtype")?.trim() ||
      (typeof bbfile?.render === "string" ? bbfile.render : undefined);
    const isDecorative =
      typeof bbfile?.isDecorative === "boolean" ? bbfile.isDecorative : undefined;

    const meta: ExtractedRefMeta | undefined =
      bbType !== undefined || isDecorative !== undefined
        ? {
            ...(bbType !== undefined ? { bbType } : {}),
            ...(isDecorative !== undefined ? { isDecorative } : {}),
          }
        : undefined;

    refs.push({
      url: resolved,
      ...(filenameHint !== undefined ? { filenameHint } : {}),
      ...(linkLabel !== undefined ? { linkLabel } : {}),
      ...(meta !== undefined ? { meta } : {}),
    });
  }

  for (const img of root.querySelectorAll("img[src]")) {
    const resolved = normalizeHttpUrl(img.getAttribute("src"), baseUrl);
    if (!resolved || !isBlackboardFile(resolved, baseUrl)) continue;

    if (seenUrls.has(resolved)) {
      skippedDuplicates++;
      continue;
    }
    seenUrls.add(resolved);

    const bbfile = parseBbFileAttribute(img.getAttribute("data-bbfile"));
    const filenameHint = firstNonEmptyString(
      bbfile?.displayName,
      bbfile?.linkName,
      bbfile?.fileName,
      img.getAttribute("alt"),
    );
    const isDecorative =
      typeof bbfile?.isDecorative === "boolean" ? bbfile.isDecorative : undefined;

    const meta: ExtractedRefMeta = {
      bbType: "image",
      ...(isDecorative !== undefined ? { isDecorative } : {}),
    };

    refs.push({
      url: resolved,
      ...(filenameHint !== undefined ? { filenameHint } : {}),
      meta,
    });
  }

  return { refs, skippedDuplicates };
}

/**
 * Parse Content-Disposition headers with RFC 5987 filename* precedence and traversal stripping.
 */
export function parseContentDisposition(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;

  let rawName: string | undefined;

  const extMatch = headerValue.match(
    /filename\*\s*=\s*(?:[A-Za-z0-9_-]+)?'[^'\r\n]*'([^;\r\n]+)/i,
  );
  if (extMatch?.[1]) {
    const stripped = extMatch[1].trim().replace(/^"(.*)"$/, "$1");
    try {
      rawName = decodeURIComponent(stripped);
    } catch {
      rawName = stripped;
    }
  } else {
    const quotedMatch = headerValue.match(/filename\s*=\s*"([^"\r\n]+)"/i);
    if (quotedMatch?.[1]) {
      rawName = quotedMatch[1];
    } else {
      const plainMatch = headerValue.match(/filename\s*=\s*([^;\r\n]+)/i);
      if (plainMatch?.[1]) {
        rawName = plainMatch[1].trim();
      }
    }
  }

  if (!rawName) return null;
  const basenameOnly = rawName.split(/[\\/]/).pop()?.trim() ?? "";
  return basenameOnly || null;
}
