import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { parseCliArgs, resolveExecutionMode } from "../src/cli.ts";
import { exportSingleCourse } from "../src/runner.ts";
import { getClipboardCandidates } from "../src/tui.ts";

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

describe("runner.ts & cli.ts — exportSingleCourse and execution mode resolution", () => {
  const tempRoots: string[] = [];
  const servers: http.Server[] = [];

  after(async () => {
    for (const s of servers) await closeServer(s);
    for (const d of tempRoots) await rm(d, { recursive: true, force: true });
  });

  it("exports into <out>/<courseName>/attempt_.../, skips T0 when courseMetaHint is provided, and writes reports", async () => {
    let t0Calls = 0;

    const { server, baseUrl } = await listenServer((req, res) => {
      const u = new URL(req.url ?? "/", baseUrl);
      if (u.pathname === "/learn/api/v1/courses/_554430_1") {
        t0Calls++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "_554430_1", displayName: "From T0" }));
        return;
      }
      if (u.pathname === "/learn/api/v1/courses/_554430_1/contents/ROOT/children") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [
              {
                id: "_ext_1",
                position: 0,
                title: "Silabo Online",
                contentHandler: "resource/x-bb-externallink",
                contentDetail: {
                  "resource/x-bb-externallink": { url: "https://example.org/syllabus" },
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);

    const outRoot = await mkdtemp(path.join(os.tmpdir(), "bb-runner-ok-"));
    tempRoots.push(outRoot);

    const result = await exportSingleCourse({
      session: { baseUrl, courseId: "_554430_1", cookie: "JSESSIONID=runner-secret" },
      outDir: outRoot,
      maxMb: 50,
      timeoutMs: 2000,
      keepRepeatedImages: false,
      courseMetaHint: {
        internalId: "_554430_1",
        academicCode: "1ASI0728-2620-16363",
        courseName: "Arquitecturas Emergentes",
      },
    });

    assert.equal(t0Calls, 0);
    assert.equal(result.authFailed, false);
    assert.equal(path.basename(path.dirname(result.attemptDir)), "Arquitecturas Emergentes");
    assert.match(path.basename(result.attemptDir), /^attempt_\d{8}_\d{6}/);
    assert.equal(result.report.totals.links_externos, 1);
    assert.equal(result.report.totals.coveragePercent, 100);
    assert.ok(result.durationMs >= 0);

    const mdContent = await readFile(path.join(result.attemptDir, result.mdPath), "utf8");
    assert.match(mdContent, /Arquitecturas Emergentes/);
    assert.equal(mdContent.includes("runner-secret"), false);
  });

  it("returns authFailed=true and persists partial reports when T1 returns HTTP 401", async () => {
    const { server, baseUrl } = await listenServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: 401 }));
    });
    servers.push(server);

    const outRoot = await mkdtemp(path.join(os.tmpdir(), "bb-runner-401-"));
    tempRoots.push(outRoot);

    const result = await exportSingleCourse({
      session: { baseUrl, courseId: "_554430_1", cookie: "JSESSIONID=expired" },
      outDir: outRoot,
      maxMb: 50,
      timeoutMs: 2000,
      keepRepeatedImages: false,
      courseMetaHint: { internalId: "_554430_1", courseName: "Curso Expirado" },
    });

    assert.equal(result.authFailed, true);
    assert.equal(result.report.abortedByAuthError, true);
    assert.equal(result.report.totals.fallidos, 1);
  });

  it("resolves execution mode accurately across TTY, non-TTY, -i, and --help", () => {
    const noArgs = parseCliArgs([]);
    assert.equal(resolveExecutionMode(noArgs, true), "tui");
    assert.equal(resolveExecutionMode(noArgs, false), "single");

    const interactiveFlag = parseCliArgs(["-i"]);
    assert.equal(interactiveFlag.interactive, true);
    assert.equal(resolveExecutionMode(interactiveFlag, true), "tui");
    assert.equal(resolveExecutionMode(interactiveFlag, false), "tui");

    const helpFlag = parseCliArgs(["--help"]);
    assert.equal(resolveExecutionMode(helpFlag, true), "help");
    assert.equal(resolveExecutionMode(helpFlag, false), "help");

    const onlyCurl = parseCliArgs(["--curl", "/tmp/bb.curl"]);
    assert.equal(resolveExecutionMode(onlyCurl, true), "tui");
    assert.equal(resolveExecutionMode(onlyCurl, false), "single");

    const fullFlags = parseCliArgs(["--curl", "/tmp/bb.curl", "--out", "/tmp/out"]);
    assert.equal(resolveExecutionMode(fullFlags, true), "single");
    assert.equal(resolveExecutionMode(fullFlags, false), "single");
  });

  it("selects platform-appropriate clipboard utilities for win32, darwin, and linux", () => {
    assert.deepEqual(
      getClipboardCandidates("win32").map((c) => c.cmd),
      ["pwsh.exe", "powershell.exe"],
    );
    assert.deepEqual(
      getClipboardCandidates("darwin").map((c) => c.cmd),
      ["pbpaste"],
    );
    assert.deepEqual(
      getClipboardCandidates("linux").map((c) => c.cmd),
      ["wl-paste", "xclip", "xsel"],
    );
  });
});
