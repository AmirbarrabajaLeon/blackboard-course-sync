import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { AuditReporter } from "../src/reporter.ts";
import { AttemptWriter, createAttemptDir } from "../src/writer.ts";

describe("reporter.ts — M-01 coverage & M-02 secret redaction", () => {
  const tempRoots: string[] = [];

  after(async () => {
    for (const dir of tempRoots) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("classifies 100% of items across the 4 buckets, handles duplicate titles, and blocks ultraDocumentBody", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "bb-reporter-"));
    tempRoots.push(base);
    const attempt = await createAttemptDir(base);
    const writer = new AttemptWriter(attempt);

    const secretCookie = "JSESSIONID=SUPER_SECRET_COOKIE_VALUE";
    const secretXsrf = "SUPER_SECRET_XSRF_999";

    const reporter = new AuditReporter({
      courseMeta: {
        internalId: "_554430_1",
        academicCode: "1ASI0728-2620-16363",
        courseName: "Arquitecturas De Software Emergentes",
      },
      attemptDirName: path.basename(attempt),
      secrets: { cookie: secretCookie, xsrfToken: secretXsrf },
    });

    reporter.add({
      category: "descargados",
      title: "ultraDocumentBody",
      coursePath: "01_Info / Guía | General",
      localPath: "01_Info/guia.pdf",
      sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/xid-1",
      contentHandler: "resource/x-bb-document",
      bytes: 2048,
    });

    reporter.add({
      category: "links_externos",
      title: "E-Sílabo 2620",
      coursePath: "E-Sílabo 2620",
      localPath: "00_E-Silabo 2620.url",
      sourceUrl: "https://upc-e2g-post.u-planner.com/silabo",
      contentHandler: "resource/x-bb-externallink",
    });

    reporter.add({
      category: "omitidos",
      title: "Verifica tus trabajos",
      coursePath: "Verifica tus trabajos",
      contentHandler: "resource/x-bb-asmt-test-link",
      reason: "assessment_not_downloadable",
    });

    reporter.add({
      category: "omitidos",
      title: "Verifica tus trabajos",
      coursePath: "Verifica tus trabajos",
      contentHandler: "resource/x-bb-asmt-test-link",
      reason: "assessment_not_downloadable",
    });

    reporter.add({
      category: "fallidos",
      title: "Recurso roto",
      coursePath: "Unidad 1 / Recurso roto",
      sourceUrl: "https://s3.example.com/file?X-Amz-Signature=deadbeef999&Cookie=" + secretCookie,
      contentHandler: "resource/x-bb-document",
      reason: `Leak attempt ${secretCookie} ${secretXsrf}`,
    });

    const { jsonPath, mdPath, report } = await reporter.writeReports(writer);

    assert.equal(report.totals.detected, 5);
    assert.equal(report.totals.descargados, 1);
    assert.equal(report.totals.links_externos, 1);
    assert.equal(report.totals.omitidos, 2);
    assert.equal(report.totals.fallidos, 1);
    assert.equal(report.totals.coveragePercent, 100);

    const jsonContent = await readFile(path.join(attempt, jsonPath), "utf8");
    const mdContent = await readFile(path.join(attempt, mdPath), "utf8");

    for (const content of [jsonContent, mdContent]) {
      assert.equal(content.includes("ultraDocumentBody"), false);
      assert.equal(content.includes(secretCookie), false);
      assert.equal(content.includes(secretXsrf), false);
      assert.equal(content.includes("deadbeef999"), false);
    }

    assert.match(mdContent, /Guía \\\| General/);
    assert.match(mdContent, /\[REDACTED\]/);
  });
});
