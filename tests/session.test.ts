import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCurlAuth, parseCurlSession, redactSecrets, tokenizeShellCommand } from "../src/session.ts";

describe("session.ts — tokenizeShellCommand & parseCurlSession", () => {
  it("parses Firefox multiline Copy as cURL with Cookie and x-blackboard-xsrf headers", () => {
    const curl = `curl 'https://aulavirtual.upc.edu.pe/learn/api/v1/courses/_554430_1/contents/ROOT/children?limit=100' \\
      -H 'User-Agent: Mozilla/5.0' \\
      -H 'Accept: application/json' \\
      -H 'x-blackboard-xsrf: token-xsrf-12345' \\
      -H 'Cookie: session_id=abc123; BbRouter=foo:bar,xsrf:fallback-ignored'`;

    const cfg = parseCurlSession(curl);
    assert.equal(cfg.baseUrl, "https://aulavirtual.upc.edu.pe");
    assert.equal(cfg.courseId, "_554430_1");
    assert.equal(cfg.cookie, "session_id=abc123; BbRouter=foo:bar,xsrf:fallback-ignored");
    assert.equal(cfg.xsrfToken, "token-xsrf-12345");
  });

  it("parses Chrome Copy as cURL using -b cookie flag and /ultra/courses/{id}/outline without XSRF header", () => {
    const curl = `curl 'https://aulavirtual.upc.edu.pe/ultra/courses/_554430_1/outline' \\
      -H 'accept: text/html' \\
      -b 'JSESSIONID=opaque-cookie-only; other=val'`;

    const cfg = parseCurlSession(curl);
    assert.equal(cfg.baseUrl, "https://aulavirtual.upc.edu.pe");
    assert.equal(cfg.courseId, "_554430_1");
    assert.equal(cfg.cookie, "JSESSIONID=opaque-cookie-only; other=val");
    assert.equal(cfg.xsrfToken, undefined);
  });

  it("falls back to extracting xsrfToken from BbRouter cookie when x-blackboard-xsrf header is absent", () => {
    const curl = `curl "https://aulavirtual.upc.edu.pe/learn/api/v1/courses/_999_1/contents/ROOT/children" -b "BbRouter=expires:123,xsrf:bbrouter-xsrf-xyz; path=/"`;

    const cfg = parseCurlSession(curl);
    assert.equal(cfg.xsrfToken, "bbrouter-xsrf-xyz");
  });

  it("supports --course-id override when cURL URL lacks courseId, and rejects malformed override", () => {
    const curlWithoutCourse = `curl 'https://aulavirtual.upc.edu.pe/learn/api/v1/users/me' -H 'Cookie: sid=ok'`;
    const cfg = parseCurlSession(curlWithoutCourse, "_12345_1");
    assert.equal(cfg.courseId, "_12345_1");

    assert.throws(() => parseCurlSession(curlWithoutCourse, "12345"), /_XXXXX_1/);
    assert.throws(() => parseCurlSession(curlWithoutCourse), /No se pudo detectar el ID interno/);
  });

  it("handles shell single-quote escapes and rejects missing Cookie or missing URL", () => {
    const tokens = tokenizeShellCommand(`curl 'https://example.org/ultra/courses/_1_1/outline' -H 'Cookie: a='\\''b'`);
    assert.equal(tokens[3], "Cookie: a='b");

    assert.throws(
      () => parseCurlSession(`curl 'https://aulavirtual.upc.edu.pe/ultra/courses/_554430_1/outline'`),
      /Cookie/,
    );
    assert.throws(() => parseCurlSession(`curl -H 'Cookie: a=b'`), /URL/);
  });

  it("redacts explicit secrets, individual cookie token values, header lines, and AWS S3 signed query parameters", () => {
    const raw =
      "Cookie: secret-cookie-val\n" +
      "Individual token leaked alone: tok_abcdef123456\n" +
      "X-Blackboard-XSRF: xsrf-999\n" +
      "GET https://prod02.files.blackboard.com/doc.pdf?X-Amz-Signature=deadbeef123&X-Amz-Credential=AKIATEST%2F2026&ok=1";

    const clean = redactSecrets(raw, {
      cookie: "lang=es_ES; sid=tok_abcdef123456; full=secret-cookie-val",
      xsrfToken: "xsrf-999",
    });

    assert.equal(clean.includes("secret-cookie-val"), false);
    assert.equal(clean.includes("tok_abcdef123456"), false);
    assert.equal(clean.includes("xsrf-999"), false);
    assert.equal(clean.includes("deadbeef123"), false);
    assert.equal(clean.includes("AKIATEST"), false);
    assert.match(clean, /X-Amz-Signature=\[REDACTED\]/);
    assert.match(clean, /&ok=1/);
  });

  it("parses auth-only cURL commands without courseId and tracks xsrfSource", () => {
    const withHeader = parseCurlAuth(
      `curl 'https://aulavirtual.upc.edu.pe/learn/api/v1/users/me/memberships?expand=course' -H 'x-blackboard-xsrf: hdr-tok' -H 'Cookie: sid=1; BbRouter=xsrf:ignored'`,
    );
    assert.equal(withHeader.auth.baseUrl, "https://aulavirtual.upc.edu.pe");
    assert.equal(withHeader.auth.xsrfToken, "hdr-tok");
    assert.equal(withHeader.auth.xsrfSource, "header");
    assert.equal(withHeader.detectedCourseId, undefined);

    const withBbRouter = parseCurlAuth(
      `curl 'https://aulavirtual.upc.edu.pe/ultra/courses/_554430_1/outline' -b 'BbRouter=expires:1,xsrf:auto-tok'`,
    );
    assert.equal(withBbRouter.auth.xsrfToken, "auto-tok");
    assert.equal(withBbRouter.auth.xsrfSource, "bbrouter");
    assert.equal(withBbRouter.detectedCourseId, "_554430_1");

    const withoutXsrf = parseCurlAuth(
      `curl 'https://aulavirtual.upc.edu.pe/ultra/course' -b 'JSESSIONID=only-cookie'`,
    );
    assert.equal(withoutXsrf.auth.xsrfToken, undefined);
    assert.equal(withoutXsrf.auth.xsrfSource, undefined);
    assert.equal(withoutXsrf.detectedCourseId, undefined);

    assert.throws(
      () => parseCurlAuth(`curl 'https://aulavirtual.upc.edu.pe/ultra/course'`),
      /Cookie/,
    );

    const windowsCmdCurl = `curl ^"https://aulavirtual.upc.edu.pe/learn/api/v1/users/me/memberships^" ^\r\n  -H ^"Cookie: sid=123^"`;
    assert.throws(() => parseCurlAuth(windowsCmdCurl), /Copy as cURL \(bash \/ POSIX\)/);
  });
});
