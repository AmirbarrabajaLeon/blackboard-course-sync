import { readFile } from "node:fs/promises";
import type { AuthSession, SessionConfig } from "./types.ts";
import { expandUserPath } from "./writer.ts";

const COURSE_URL_PATTERN = /(?:\/learn\/api\/v1|\/ultra)\/courses\/(_\d+_\d+)/;
const VALID_COURSE_ID_PATTERN = /^_\d+_\d+$/;
const BBROUTER_XSRF_PATTERN = /\bBbRouter=[^;]*?xsrf:([^;,\s]+)/;
const WINDOWS_CMD_CURL_PATTERN = /\^\r?\n|\^"/;
const ANSI_C_ESCAPES: Record<string, string> = {
  "\\": "\\",
  "'": "'",
  '"': '"',
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * Tokenize a copied POSIX/bash cURL command string, respecting quotes and line continuations.
 */
export function tokenizeShellCommand(input: string): string[] {
  const collapsed = input.replace(/\\\r?\n/g, " ");
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let i = 0;

  while (i < collapsed.length) {
    const ch = collapsed[i]!;

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      i++;
      continue;
    }

    inToken = true;

    // ANSI-C single-quoted string: $'...'
    if (ch === "$" && collapsed[i + 1] === "'") {
      i += 2;
      while (i < collapsed.length && collapsed[i] !== "'") {
        if (collapsed[i] === "\\" && i + 1 < collapsed.length) {
          const next = collapsed[i + 1]!;
          current += ANSI_C_ESCAPES[next] ?? next;
          i += 2;
        } else {
          current += collapsed[i]!;
          i++;
        }
      }
      if (collapsed[i] === "'") i++;
      continue;
    }

    // Single-quoted literal string: '...'
    if (ch === "'") {
      i++;
      while (i < collapsed.length && collapsed[i] !== "'") {
        current += collapsed[i]!;
        i++;
      }
      if (collapsed[i] === "'") i++;
      continue;
    }

    // Double-quoted string: "..."
    if (ch === '"') {
      i++;
      while (i < collapsed.length && collapsed[i] !== '"') {
        if (collapsed[i] === "\\" && i + 1 < collapsed.length) {
          const next = collapsed[i + 1]!;
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            current += next;
            i += 2;
            continue;
          }
        }
        current += collapsed[i]!;
        i++;
      }
      if (collapsed[i] === '"') i++;
      continue;
    }

    // Unquoted backslash escape
    if (ch === "\\" && i + 1 < collapsed.length) {
      current += collapsed[i + 1]!;
      i += 2;
      continue;
    }

    current += ch;
    i++;
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Extract an internal Blackboard course ID (_XXXXX_1) from a learn API or Ultra course URL.
 */
export function extractCourseIdFromUrl(rawUrl: string): string | undefined {
  try {
    const parsedUrl = new URL(rawUrl);
    const match = parsedUrl.pathname.match(COURSE_URL_PATTERN);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Validate and trim an explicit internal Blackboard course ID (_XXXXX_1).
 */
export function validateCourseId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!VALID_COURSE_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `El --course-id '${trimmed}' no tiene el formato esperado (_XXXXX_1).`,
    );
  }
  return trimmed;
}

/**
 * Parse a "Copy as cURL" command into an AuthSession without requiring a courseId in the URL.
 */
export function parseCurlAuth(rawCurl: string): { auth: AuthSession; detectedCourseId?: string } {
  const tokens = tokenizeShellCommand(rawCurl);
  if (tokens.length === 0) {
    throw new Error("El archivo/entrada cURL está vacío.");
  }

  let rawUrl: string | undefined;
  const cookies: string[] = [];
  let xsrfToken: string | undefined;
  let xsrfSource: "header" | "bbrouter" | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;

    if (token === "--url" && i + 1 < tokens.length) {
      rawUrl = tokens[++i];
      continue;
    }
    if (token.startsWith("--url=")) {
      rawUrl = token.slice("--url=".length);
      continue;
    }

    if ((token === "-H" || token === "--header") && i + 1 < tokens.length) {
      const headerLine = tokens[++i]!;
      const colonIdx = headerLine.indexOf(":");
      if (colonIdx !== -1) {
        const name = headerLine.slice(0, colonIdx).trim().toLowerCase();
        const value = headerLine.slice(colonIdx + 1).trim();
        if (name === "cookie" && value) {
          cookies.push(value);
        } else if (name === "x-blackboard-xsrf" && value) {
          xsrfToken = value;
          xsrfSource = "header";
        }
      }
      continue;
    }
    if (token.startsWith("--header=")) {
      const headerLine = token.slice("--header=".length);
      const colonIdx = headerLine.indexOf(":");
      if (colonIdx !== -1) {
        const name = headerLine.slice(0, colonIdx).trim().toLowerCase();
        const value = headerLine.slice(colonIdx + 1).trim();
        if (name === "cookie" && value) {
          cookies.push(value);
        } else if (name === "x-blackboard-xsrf" && value) {
          xsrfToken = value;
          xsrfSource = "header";
        }
      }
      continue;
    }

    if ((token === "-b" || token === "--cookie") && i + 1 < tokens.length) {
      const cookieVal = tokens[++i]!.trim();
      if (cookieVal) cookies.push(cookieVal);
      continue;
    }
    if (token.startsWith("--cookie=")) {
      const cookieVal = token.slice("--cookie=".length).trim();
      if (cookieVal) cookies.push(cookieVal);
      continue;
    }

    if (!rawUrl && /^https?:\/\//i.test(token)) {
      rawUrl = token;
    }
  }

  const looksLikeWindowsCmdCurl = WINDOWS_CMD_CURL_PATTERN.test(rawCurl);

  if (!rawUrl) {
    if (looksLikeWindowsCmdCurl) {
      throw new Error(
        "Parece ser un 'Copy as cURL (cmd/Windows)'. Usa 'Copy as cURL (bash / POSIX)' en DevTools.",
      );
    }
    throw new Error("No se encontró ninguna URL http/https en el comando cURL.");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    if (looksLikeWindowsCmdCurl) {
      throw new Error(
        "Parece ser un 'Copy as cURL (cmd/Windows)'. Usa 'Copy as cURL (bash / POSIX)' en DevTools.",
      );
    }
    throw new Error("La URL extraída del comando cURL no es válida.");
  }

  const baseUrl = parsedUrl.origin;
  const detectedCourseId = extractCourseIdFromUrl(parsedUrl.href);

  const cookie = cookies.join("; ").trim();
  if (!cookie) {
    if (looksLikeWindowsCmdCurl) {
      throw new Error(
        "Parece ser un 'Copy as cURL (cmd/Windows)'. Usa 'Copy as cURL (bash / POSIX)' en DevTools.",
      );
    }
    throw new Error(
      "No se encontró la cabecera Cookie ni el flag -b/--cookie en el comando cURL.",
    );
  }

  if (!xsrfToken) {
    const bbRouterMatch = cookie.match(BBROUTER_XSRF_PATTERN);
    if (bbRouterMatch?.[1]) {
      xsrfToken = bbRouterMatch[1];
      xsrfSource = "bbrouter";
    }
  }

  const auth: AuthSession = {
    baseUrl,
    cookie,
    ...(xsrfToken !== undefined ? { xsrfToken } : {}),
    ...(xsrfSource !== undefined ? { xsrfSource } : {}),
  };

  return detectedCourseId !== undefined ? { auth, detectedCourseId } : { auth };
}

/**
 * Parse a "Copy as cURL" command into a validated SessionConfig without leaking secrets.
 */
export function parseCurlSession(rawCurl: string, courseIdOverride?: string): SessionConfig {
  const { auth, detectedCourseId } = parseCurlAuth(rawCurl);

  const courseId =
    courseIdOverride !== undefined ? validateCourseId(courseIdOverride) : detectedCourseId;

  if (!courseId) {
    throw new Error(
      "No se pudo detectar el ID interno del curso (_XXXXX_1) en la URL del cURL. Usa --course-id <_XXXXX_1>.",
    );
  }

  return {
    ...auth,
    courseId,
  };
}

/**
 * Load raw cURL command text either from stdin ("-") or a local file path.
 */
export async function loadCurlInput(curlPath: string): Promise<string> {
  if (curlPath === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  return readFile(expandUserPath(curlPath), "utf8");
}

/**
 * Scrub session cookies, XSRF tokens, and AWS S3 signed URL parameters from diagnostic text.
 */
export function redactSecrets(
  text: string,
  secrets?: { cookie?: string; xsrfToken?: string },
): string {
  let out = text;

  if (secrets?.cookie) {
    out = out.replaceAll(secrets.cookie, "[REDACTED]");
    for (const part of secrets.cookie.split(";")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) continue;
      const val = part.slice(eqIdx + 1).trim();
      if (val.length >= 8) {
        out = out.replaceAll(val, "[REDACTED]");
      }
    }
  }
  if (secrets?.xsrfToken) {
    out = out.replaceAll(secrets.xsrfToken, "[REDACTED]");
  }

  out = out.replace(/(cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]");
  out = out.replace(/(x-blackboard-xsrf\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]");
  out = out.replace(
    /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|AWSAccessKeyId|Signature)=)[^&\s"'<>]+/gi,
    "$1[REDACTED]",
  );

  return out;
}
