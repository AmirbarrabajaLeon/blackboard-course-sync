import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AuthError, BlackboardClient, listEnrolledCourses } from "../src/client.ts";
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

describe("client.ts — T0, paginated T1, and streaming T2 via local HTTP mocks", () => {
  const tempRoots: string[] = [];
  const servers: http.Server[] = [];

  after(async () => {
    for (const s of servers) await closeServer(s);
    for (const d of tempRoots) await rm(d, { recursive: true, force: true });
  });

  it("reports streamed bytes and completion without requiring a network connection", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-progress-"));
    tempRoots.push(root);
    const writer = new AttemptWriter(root);
    const client = new BlackboardClient({
      session: { baseUrl: "https://example.test", courseId: "_1_1", cookie: "test" },
      maxBytes: 1024,
      timeoutMs: 2000,
    });
    const headers = new Headers({ "content-length": "6" });
    t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("abc"));
        controller.enqueue(Buffer.from("def"));
        controller.close();
      },
    }), { headers }));

    for (const mode of ["known", "compressed", "unknown"]) {
      if (mode === "compressed") headers.set("content-encoding", "gzip");
      if (mode === "unknown") {
        headers.delete("content-length");
        headers.delete("content-encoding");
      }
      const events: Array<[number, number | undefined]> = [];
      const result = await client.downloadToTempAndCommit("/bbcswebdav/a.pdf", writer, mode, {
        fallbackTitle: "a.pdf",
        onTransfer: (_name, bytes, total) => events.push([bytes, total]),
      });
      assert.equal(result.category, "descargados");
      assert.deepEqual(events[0], [3, mode === "known" ? 6 : undefined]);
      assert.deepEqual(events.at(-1), [6, 6]);
    }
  });

  it("executes T0 metadata fetch, T1 multi-page pagination, and 401/403 AuthError detection", async () => {
    const courseJson = await readFile(path.join(__dirname, "fixtures/01_course.json"), "utf8");
    const seenApiRequests: Array<{ url: string; cookie?: string; xsrf?: string }> = [];

    const { server, baseUrl } = await listenServer((req, res) => {
      const u = new URL(req.url ?? "/", baseUrl);
      seenApiRequests.push({
        url: u.pathname + u.search,
        cookie: req.headers.cookie,
        xsrf: req.headers["x-blackboard-xsrf"] as string | undefined,
      });

      if (u.pathname === "/learn/api/v1/courses/_554430_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(courseJson);
        return;
      }

      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/ROOT/children") {
        const offset = Number(u.searchParams.get("offset") ?? "0");
        res.writeHead(200, { "content-type": "application/json" });
        if (offset === 0) {
          res.end(
            JSON.stringify({
              paging: { limit: 100, offset: 0, count: 3, nextPage: "?limit=100&offset=2" },
              results: [
                { id: "_1_1", title: "Item 1", position: 0, contentHandler: "resource/x-bb-lesson" },
                { id: "_2_1", title: "Item 2", position: 1, contentHandler: "resource/x-bb-lesson" },
              ],
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              paging: { limit: 100, offset: 2, count: 3, nextPage: "" },
              results: [
                { id: "_3_1", title: "Item 3", position: 2, contentHandler: "resource/x-bb-lesson" },
              ],
            }),
          );
        }
        return;
      }

      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/_auth_fail/children") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: 401, message: "Unauthorized" }));
        return;
      }

      res.writeHead(404).end();
    });
    servers.push(server);

    const client = new BlackboardClient({
      session: {
        baseUrl,
        courseId: "_554430_1",
        cookie: "JSESSIONID=mock-cookie",
        xsrfToken: "mock-xsrf",
      },
      timeoutMs: 2000,
    });

    const meta = await client.fetchCourseMeta();
    assert.equal(meta.internalId, "_554430_1");
    assert.equal(meta.academicCode, "1ASI0728-2620-16363");
    assert.equal(meta.courseName, "Arquitecturas De Software Emergentes - Presencial");

    const nodes = await client.listAllChildren("ROOT");
    assert.equal(nodes.length, 3);
    assert.deepEqual(
      nodes.map((n) => n.id),
      ["_1_1", "_2_1", "_3_1"],
    );

    // T1 requests must carry both Cookie and x-blackboard-xsrf
    assert.equal(seenApiRequests[1]?.cookie, "JSESSIONID=mock-cookie");
    assert.equal(seenApiRequests[1]?.xsrf, "mock-xsrf");

    await assert.rejects(() => client.listAllChildren("_auth_fail"), (err) => {
      assert.ok(err instanceof AuthError);
      assert.equal(err.status, 401);
      return true;
    });
  });

  it("streams T2 across cross-origin 302 redirect without leaking Cookie/XSRF, and enforces size/0-byte/timeout limits", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "bb-client-t2-"));
    tempRoots.push(base);
    const attempt = await createAttemptDir(base);
    const writer = new AttemptWriter(attempt);

    const s3HeadersLog: Array<{ cookie?: string; xsrf?: string }> = [];
    const originHeadersLog: Array<{ path: string; cookie?: string; xsrf?: string }> = [];

    const { server: s3Server, baseUrl: s3BaseUrl } = await listenServer((req, res) => {
      s3HeadersLog.push({
        cookie: req.headers.cookie,
        xsrf: req.headers["x-blackboard-xsrf"] as string | undefined,
      });

      if (req.url?.startsWith("/signed/ok")) {
        res.writeHead(200, {
          "content-type": "application/msword",
          "content-disposition": `attachment; filename="fallback.doc"; filename*=UTF-8''Plantilla%20WBS.doc`,
        });
        res.end(Buffer.from("DOC_BINARY_PAYLOAD"));
        return;
      }

      if (req.url?.startsWith("/signed/zero")) {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(Buffer.alloc(0));
        return;
      }

      if (req.url?.startsWith("/bbcswebdav/courses/1ASI0728/lectures/upc-pre-si728-architecture_v1.pdf")) {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(Buffer.from("%PDF-1.4 REDIRECTED_BY_PATH"));
        return;
      }

      res.writeHead(404).end();
    });
    servers.push(s3Server);

    const { server: originServer, baseUrl } = await listenServer((req, res) => {
      const reqPath = req.url ?? "/";
      originHeadersLog.push({
        path: reqPath,
        cookie: req.headers.cookie,
        xsrf: req.headers["x-blackboard-xsrf"] as string | undefined,
      });

      if (reqPath === "/bbcswebdav/ok") {
        res.writeHead(302, {
          location: `${s3BaseUrl}/signed/ok?X-Amz-Signature=secret123`,
        });
        res.end();
        return;
      }

      if (reqPath === "/bbcswebdav/pid-1/xid-redirect-name") {
        res.writeHead(302, {
          location: `${s3BaseUrl}/bbcswebdav/courses/1ASI0728/lectures/upc-pre-si728-architecture_v1.pdf`,
        });
        res.end();
        return;
      }

      if (reqPath === "/bbcswebdav/forbidden") {
        res.writeHead(403).end();
        return;
      }

      if (reqPath === "/bbcswebdav/notfound") {
        res.writeHead(404).end();
        return;
      }

      if (reqPath === "/bbcswebdav/zero") {
        res.writeHead(302, { location: `${s3BaseUrl}/signed/zero` });
        res.end();
        return;
      }

      if (reqPath === "/bbcswebdav/too-big-header") {
        res.writeHead(200, { "content-length": "5000", "content-type": "application/pdf" });
        res.end(Buffer.alloc(5000, 65));
        return;
      }

      if (reqPath === "/bbcswebdav/too-big-stream") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.write(Buffer.alloc(600, 65));
        setTimeout(() => {
          if (!res.destroyed) {
            res.write(Buffer.alloc(600, 66));
            res.end();
          }
        }, 20);
        return;
      }

      if (reqPath === "/bbcswebdav/slow") {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200).end("late");
          }
        }, 500);
        return;
      }

      res.writeHead(404).end();
    });
    servers.push(originServer);

    const client = new BlackboardClient({
      session: {
        baseUrl,
        courseId: "_554430_1",
        cookie: "JSESSIONID=t2-secret-cookie",
        xsrfToken: "should-never-be-sent-on-t2",
      },
      maxBytes: 1024,
      timeoutMs: 150,
    });

    // 1. Successful T2 with cross-origin redirect + RFC 5987 Content-Disposition
    const okRes = await client.downloadToTempAndCommit("/bbcswebdav/ok", writer, "01_Info", {
      fallbackTitle: "Fallback",
    });
    assert.deepEqual(okRes, {
      category: "descargados",
      localPath: "01_Info/Plantilla WBS.doc",
      bytes: 18,
      filename: "Plantilla WBS.doc",
    });
    assert.equal(await readFile(path.join(attempt, okRes.localPath), "utf8"), "DOC_BINARY_PAYLOAD");

    // Verify Origin got Cookie ONLY (no XSRF), and cross-origin S3 got NEITHER Cookie nor XSRF
    assert.equal(originHeadersLog[0]?.cookie, "JSESSIONID=t2-secret-cookie");
    assert.equal(originHeadersLog[0]?.xsrf, undefined);
    assert.equal(s3HeadersLog[0]?.cookie, undefined);
    assert.equal(s3HeadersLog[0]?.xsrf, undefined);

    // 1b. Redirect to URL carrying real filename in pathname without Content-Disposition
    const redirectNameRes = await client.downloadToTempAndCommit(
      "/bbcswebdav/pid-1/xid-redirect-name",
      writer,
      "01_Info",
      { fallbackTitle: "S01|Recursos de aprendizaje" },
    );
    assert.deepEqual(redirectNameRes, {
      category: "descargados",
      localPath: "01_Info/upc-pre-si728-architecture_v1.pdf",
      bytes: 27,
      filename: "upc-pre-si728-architecture_v1.pdf",
    });

    // 2. 403 -> omitidos, 404 -> fallidos, 0-byte -> fallidos
    assert.deepEqual(
      await client.downloadToTempAndCommit("/bbcswebdav/forbidden", writer, "01_Info", {
        fallbackTitle: "Secret",
      }),
      { category: "omitidos", reason: "restricted_or_forbidden" },
    );

    assert.deepEqual(
      await client.downloadToTempAndCommit("/bbcswebdav/notfound", writer, "01_Info", {
        fallbackTitle: "Missing",
      }),
      { category: "fallidos", reason: "http_404" },
    );

    assert.deepEqual(
      await client.downloadToTempAndCommit("/bbcswebdav/zero", writer, "01_Info", {
        fallbackTitle: "Empty",
      }),
      { category: "fallidos", reason: "empty_file_0_bytes" },
    );

    // 3. Max size check via Content-Length header & streaming chunks without Content-Length
    assert.deepEqual(
      await client.downloadToTempAndCommit("/bbcswebdav/too-big-header", writer, "01_Info", {
        fallbackTitle: "BigHeader",
      }),
      { category: "omitidos", reason: "exceeds_max_size_1024" },
    );

    assert.deepEqual(
      await client.downloadToTempAndCommit("/bbcswebdav/too-big-stream", writer, "01_Info", {
        fallbackTitle: "BigStream",
      }),
      { category: "omitidos", reason: "exceeds_max_size_1024" },
    );

    // 4. Request timeout
    assert.deepEqual(
      await client.downloadToTempAndCommit("/bbcswebdav/slow", writer, "01_Info", {
        fallbackTitle: "Slow",
      }),
      { category: "fallidos", reason: "request_timeout" },
    );

    // Verify zero .part files remain on disk
    const dirFiles = (await readdir(path.join(attempt, "01_Info"))).sort();
    assert.deepEqual(dirFiles, ["Plantilla WBS.doc", "upc-pre-si728-architecture_v1.pdf"]);
  });

  it("discovers enrolled courses via T0b pagination, deduplicates by internalId, sorts active first, and surfaces 401/403 AuthError", async () => {
    const seenHeaders: Array<{ cookie?: string; xsrf?: string }> = [];
    let failMode: 0 | 401 | 403 = 0;

    const { server, baseUrl } = await listenServer((req, res) => {
      const u = new URL(req.url ?? "/", baseUrl);
      seenHeaders.push({
        cookie: req.headers.cookie,
        xsrf: req.headers["x-blackboard-xsrf"] as string | undefined,
      });

      if (failMode !== 0) {
        res.writeHead(failMode, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: failMode }));
        return;
      }

      if (u.pathname === "/learn/api/v1/users/me/memberships") {
        assert.equal(u.searchParams.get("expand"), "course");
        const offset = Number(u.searchParams.get("offset") ?? "0");
        res.writeHead(200, { "content-type": "application/json" });
        if (offset === 0) {
          res.end(
            JSON.stringify({
              paging: { limit: 200, offset: 0, count: 3, nextPage: "?limit=200&offset=2" },
              results: [
                {
                  courseId: "_200_1",
                  isAvailable: true,
                  course: {
                    id: "_200_1",
                    courseId: "1ASI0999-OLD",
                    displayName: "Zeta Cerrado",
                    isClosed: true,
                    isOrganization: false,
                    term: { name: "202510-AC" },
                  },
                },
                {
                  courseId: "_100_1",
                  isAvailable: true,
                  course: {
                    id: "_100_1",
                    courseId: "1ASI0728-2620-16363",
                    displayName: "Arquitecturas De Software Emergentes - Presencial",
                    isClosed: false,
                    isOrganization: false,
                    term: { name: "202620-AC" },
                  },
                },
              ],
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              paging: { limit: 200, offset: 2, count: 3, nextPage: "" },
              results: [
                // Duplicate internalId should be ignored
                {
                  courseId: "_100_1",
                  isAvailable: true,
                  course: { id: "_100_1", displayName: "Duplicado" },
                },
                {
                  courseId: "_300_1",
                  isAvailable: true,
                  course: {
                    id: "_300_1",
                    displayId: "1ASI0438-2620-9053",
                    name: "Calidad Y Mejora De Procesos",
                    isClosed: false,
                    isOrganization: false,
                    term: { name: "202620-AC" },
                  },
                },
              ],
            }),
          );
        }
        return;
      }

      res.writeHead(404).end();
    });
    servers.push(server);

    const auth = {
      baseUrl,
      cookie: "JSESSIONID=t0b-cookie",
      xsrfToken: "t0b-xsrf",
      xsrfSource: "header" as const,
    };

    const courses = await listEnrolledCourses(auth, { timeoutMs: 2000 });
    assert.deepEqual(courses, [
      {
        internalId: "_100_1",
        courseName: "Arquitecturas De Software Emergentes - Presencial",
        academicCode: "1ASI0728-2620-16363",
        termName: "202620-AC",
        isAvailable: true,
        isClosed: false,
        isOrganization: false,
      },
      {
        internalId: "_300_1",
        courseName: "Calidad Y Mejora De Procesos",
        academicCode: "1ASI0438-2620-9053",
        termName: "202620-AC",
        isAvailable: true,
        isClosed: false,
        isOrganization: false,
      },
      {
        internalId: "_200_1",
        courseName: "Zeta Cerrado",
        academicCode: "1ASI0999-OLD",
        termName: "202510-AC",
        isAvailable: true,
        isClosed: true,
        isOrganization: false,
      },
    ]);

    assert.equal(seenHeaders[0]?.cookie, "JSESSIONID=t0b-cookie");
    assert.equal(seenHeaders[0]?.xsrf, "t0b-xsrf");

    failMode = 401;
    await assert.rejects(
      () => listEnrolledCourses(auth, { timeoutMs: 2000 }),
      (err) => err instanceof AuthError && err.status === 401,
    );

    failMode = 403;
    await assert.rejects(
      () => listEnrolledCourses(auth, { timeoutMs: 2000 }),
      (err) => err instanceof AuthError && err.status === 403,
    );
  });
});
