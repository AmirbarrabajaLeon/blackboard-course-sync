import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCrawl } from "../src/cli.ts";
import { BlackboardClient } from "../src/client.ts";
import { AuditReporter } from "../src/reporter.ts";
import type { BbChildrenResponse } from "../src/types.ts";
import { AttemptWriter, createAttemptDir } from "../src/writer.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function listenServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("cli.ts — end-to-end offline DFS crawl using UPC fixtures", () => {
  const tempRoots: string[] = [];
  const servers: http.Server[] = [];

  after(async () => {
    for (const s of servers) await closeServer(s);
    for (const d of tempRoots) await rm(d, { recursive: true, force: true });
  });

  it("crawls containers, downloads bbcswebdav docs + externallink PDFs, keeps text-only folders lazy, and enforces M-01=100%", async () => {
    const courseJson = await readFile(path.join(__dirname, "fixtures/01_course.json"), "utf8");
    const rootRaw = await readFile(path.join(__dirname, "fixtures/02_root_children.json"), "utf8");
    const pageRaw = await readFile(path.join(__dirname, "fixtures/03_page_children.json"), "utf8");

    const rootData = JSON.parse(rootRaw) as BbChildrenResponse;
    // Keep 00 E-Silabo, 01 Informacion general, and add one synthetic unknown handler; trim units 2..4 to focus on full scenario cleanly
    const syntheticRoot: BbChildrenResponse = {
      paging: { limit: 100, count: 7, offset: 0, nextPage: "" },
      results: [
        rootData.results[0]!, // externallink E-Silabo 2620
        rootData.results[1]!, // lesson Informacion general (_74449589_1)
        rootData.results[6]!, // bltiplacement-Leganto
        rootData.results[7]!, // asmt-test-link Verifica tus trabajos
        rootData.results[8]!, // bltiplacement-TutorIALAULT
        rootData.results[9]!, // asmt-test-link Verifica tus trabajos
        {
          id: "_999001_1",
          position: 10,
          title: "Archivo futuro",
          contentHandler: "resource/x-bb-file",
        },
      ],
    };

    const { server, baseUrl } = await listenServer((req, res) => {
      const u = new URL(req.url ?? "/", baseUrl);

      if (u.pathname === "/learn/api/v1/courses/_554430_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(courseJson);
        return;
      }

      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/ROOT/children") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(syntheticRoot));
        return;
      }

      // Informacion general (_74449589_1): contains a text-only Ultra page + Final Project folder
      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/_74449589_1/children") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [
              {
                id: "_74449599_1",
                position: 1,
                title: "Descripción del curso",
                contentHandler: "resource/x-bb-folder",
                contentDetail: { "resource/x-bb-folder": { isBbPage: true, isFolder: true } },
              },
              {
                id: "_75360893_1",
                position: 4,
                title: "Final Project",
                contentHandler: "resource/x-bb-folder",
                contentDetail: { "resource/x-bb-folder": { isBbPage: false, isFolder: true } },
              },
            ],
          }),
        );
        return;
      }

      // Text-only Ultra page (_74449599_1): HTML paragraph without links/files
      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/_74449599_1/children") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [
              {
                id: "_74449599_doc",
                position: 0,
                title: "ultraDocumentBody",
                contentHandler: "resource/x-bb-document",
                body: { rawText: "<p>Bienvenido al curso de arquitecturas.</p>" },
              },
            ],
          }),
        );
        return;
      }

      // Final Project folder (_75360893_1): contains Ultra Page (_75360895_1) + externallink pointing to /bbcswebdav/ PDF
      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/_75360893_1/children") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [
              {
                id: "_75360895_1",
                position: 0,
                title: "Trabajo Final - Project Statement",
                contentHandler: "resource/x-bb-folder",
                contentDetail: { "resource/x-bb-folder": { isBbPage: true, isFolder: true } },
              },
              {
                id: "_75360896_1",
                position: 1,
                title: "Final Project ABET Rubric",
                contentHandler: "resource/x-bb-externallink",
                contentDetail: {
                  "resource/x-bb-externallink": {
                    url: `${baseUrl}/bbcswebdav/courses/SI728-RE/docs/upc-pre-202401-si728-final-project-rubrics-tf1-abet_v1.pdf`,
                  },
                },
              },
            ],
          }),
        );
        return;
      }

      // Page _75360895_1: rewrite fixture origin from aulavirtual.upc.edu.pe -> local mock baseUrl
      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/_75360895_1/children") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(pageRaw.replaceAll("https://aulavirtual.upc.edu.pe", baseUrl));
        return;
      }

      // Binary downloads
      if (u.pathname === "/bbcswebdav/pid-75360899-dt-content-rid-1279365365_1/xid-1279365365_1") {
        res.writeHead(200, {
          "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        });
        res.end(Buffer.from("DOCX_ACTIVE_CONTENT"));
        return;
      }

      if (
        u.pathname ===
        "/bbcswebdav/courses/SI728-RE/docs/upc-pre-202401-si728-final-project-rubrics-tf1-abet_v1.pdf"
      ) {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(Buffer.from("%PDF-1.7 ABET RUBRIC"));
        return;
      }

      res.writeHead(404).end();
    });
    servers.push(server);

    const outRoot = await mkdtemp(path.join(os.tmpdir(), "bb-cli-e2e-"));
    tempRoots.push(outRoot);

    const session = {
      baseUrl,
      courseId: "_554430_1",
      cookie: "JSESSIONID=SECRET_SHOULD_NEVER_LEAK",
      xsrfToken: "XSRF_SHOULD_NEVER_LEAK",
    };

    const client = new BlackboardClient({ session, timeoutMs: 2000 });
    const courseMeta = await client.fetchCourseMeta();
    const attemptDir = await createAttemptDir(outRoot);
    const writer = new AttemptWriter(attemptDir);
    const reporter = new AuditReporter({
      courseMeta,
      attemptDirName: path.basename(attemptDir),
      secrets: { cookie: session.cookie, xsrfToken: session.xsrfToken },
    });

    const { authFailed } = await runCrawl({ session, client, writer, reporter, courseMeta });
    assert.equal(authFailed, false);

    const { jsonPath, mdPath, report } = await reporter.writeReports(writer);

    // Expect 9 classified entries total:
    // 2 downloads (.docx from 03_page_children + .pdf from externallink)
    // 1 external .url (E-Silabo 2620)
    // 6 omitted (text-only page, Leganto, Verifica #1, TutorIALAULT, Verifica #2, resource/x-bb-file)
    assert.equal(report.totals.detected, 9);
    assert.equal(report.totals.descargados, 2);
    assert.equal(report.totals.links_externos, 1);
    assert.equal(report.totals.omitidos, 6);
    assert.equal(report.totals.fallidos, 0);
    assert.equal(report.totals.coveragePercent, 100);

    // Verify lazy folder rule: text-only Ultra page folder must NOT exist on disk
    assert.equal(
      await pathExists(path.join(attemptDir, "01_Información general/01_Descripción del curso")),
      false,
    );

    // Verify downloaded files exist with expected non-empty content
    const docxRel = "01_Información general/04_Final Project/00_Trabajo Final - Project Statement/Trabajo Final - Project Statement 1ASI0728_202620.docx";
    const pdfRel = "01_Información general/04_Final Project/upc-pre-202401-si728-final-project-rubrics-tf1-abet_v1.pdf";
    assert.equal(await readFile(path.join(attemptDir, docxRel), "utf8"), "DOCX_ACTIVE_CONTENT");
    assert.equal(await readFile(path.join(attemptDir, pdfRel), "utf8"), "%PDF-1.7 ABET RUBRIC");

    // Verify .url shortcut
    assert.equal(
      await readFile(path.join(attemptDir, "00_E-Sílabo 2620.url"), "utf8"),
      "[InternetShortcut]\nURL=https://upc-e2g-post.u-planner.com/assessment/public/syllabus/share-link?sectionCode=UG-202620_1ASI0728-16363\n",
    );

    // Verify zero "ultraDocumentBody" and zero secrets in both JSON and MD reports
    const jsonRaw = await readFile(path.join(attemptDir, jsonPath), "utf8");
    const mdRaw = await readFile(path.join(attemptDir, mdPath), "utf8");
    for (const raw of [jsonRaw, mdRaw]) {
      assert.equal(raw.includes("ultraDocumentBody"), false);
      assert.equal(raw.includes("SECRET_SHOULD_NEVER_LEAK"), false);
      assert.equal(raw.includes("XSRF_SHOULD_NEVER_LEAK"), false);
    }
  });

  it("writes partial reports and returns authFailed=true when T1 hits HTTP 401", async () => {
    const { server, baseUrl } = await listenServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: 401, message: "Expired" }));
    });
    servers.push(server);

    const outRoot = await mkdtemp(path.join(os.tmpdir(), "bb-cli-authfail-"));
    tempRoots.push(outRoot);

    const session = { baseUrl, courseId: "_554430_1", cookie: "JSESSIONID=expired" };
    const client = new BlackboardClient({ session, timeoutMs: 2000 });
    const courseMeta = await client.fetchCourseMeta();
    const attemptDir = await createAttemptDir(outRoot);
    const writer = new AttemptWriter(attemptDir);
    const reporter = new AuditReporter({
      courseMeta,
      attemptDirName: path.basename(attemptDir),
      secrets: { cookie: session.cookie },
    });

    const { authFailed } = await runCrawl({ session, client, writer, reporter, courseMeta });
    assert.equal(authFailed, true);

    const { report } = await reporter.writeReports(writer);
    assert.equal(report.abortedByAuthError, true);
    assert.equal(report.totals.fallidos, 1);
    assert.equal(report.fallidos[0]?.reason, "auth_error_http_401");
  });

  it("defends against container cycles and duplicate pagination node IDs without infinite recursion", async () => {
    const { server, baseUrl } = await listenServer((req, res) => {
      const u = new URL(req.url ?? "/", baseUrl);
      res.writeHead(200, { "content-type": "application/json" });
      if (u.pathname.endsWith("/contents/ROOT/children")) {
        res.end(
          JSON.stringify({
            results: [
              { id: "_loop_1", position: 0, title: "Unidad Cíclica", contentHandler: "resource/x-bb-folder" },
              { id: "_loop_1", position: 0, title: "Unidad Cíclica Duplicada", contentHandler: "resource/x-bb-folder" },
            ],
          }),
        );
        return;
      }
      if (u.pathname.endsWith("/contents/_loop_1/children")) {
        res.end(
          JSON.stringify({
            results: [
              { id: "ROOT", position: 0, title: "Back to ROOT", contentHandler: "resource/x-bb-folder" },
            ],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ results: [] }));
    });
    servers.push(server);

    const outRoot = await mkdtemp(path.join(os.tmpdir(), "bb-cli-cycle-"));
    tempRoots.push(outRoot);

    const session = { baseUrl, courseId: "_554430_1", cookie: "JSESSIONID=testcookie123" };
    const client = new BlackboardClient({ session, timeoutMs: 2000 });
    const courseMeta = { internalId: "_554430_1", courseName: "Test Cycle Course" };
    const attemptDir = await createAttemptDir(outRoot);
    const writer = new AttemptWriter(attemptDir);
    const reporter = new AuditReporter({ courseMeta, attemptDirName: path.basename(attemptDir) });

    const { authFailed } = await runCrawl({ session, client, writer, reporter, courseMeta });
    assert.equal(authFailed, false);

    const { report } = await reporter.writeReports(writer);
    assert.equal(report.totals.omitidos, 1);
    assert.equal(report.omitidos[0]?.reason, "cycle_or_duplicate_container");
    assert.equal(report.totals.coveragePercent, 100);
  });
});
