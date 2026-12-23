import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  AttemptWriter,
  assertWithinRoot,
  createAttemptDir,
  createCourseAttemptDir,
  expandUserPath,
  formatIndex,
  isImageFilename,
  resolveDownloadFilename,
  sanitizeSegment,
} from "../src/writer.ts";

describe("writer.ts — sanitization, path safety, collisions, and atomic writes", () => {
  const tempRoots: string[] = [];

  after(async () => {
    for (const dir of tempRoots) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("formats indices and sanitizes illegal characters, trailing dots, and traversal names", () => {
    assert.equal(formatIndex(0), "00");
    assert.equal(formatIndex(4), "04");
    assert.equal(formatIndex(12), "12");

    assert.equal(sanitizeSegment("U1|Overview"), "U1_Overview");
    assert.equal(sanitizeSegment("Unidad N˚ 1: Overview..."), "Unidad N˚ 1_ Overview");
    assert.equal(sanitizeSegment(".."), "untitled");
    assert.equal(sanitizeSegment("."), "untitled");
    assert.equal(sanitizeSegment("a\x00b/c\\d?e*f<g>h\"i"), "ab_c_d_e_f_g_h_i");
  });

  it("resolves download filenames respecting the 4-level priority chain", () => {
    assert.equal(
      resolveDownloadFilename({
        contentDisposition: `attachment; filename="old.doc"; filename*=UTF-8''Plantilla%20WBS.doc`,
        bbFileHint: "hint.docx",
        sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/xid-1_1",
        fallbackTitle: "ultraDocumentBody",
        contentType: "application/pdf",
      }),
      "Plantilla WBS.doc",
    );

    assert.equal(
      resolveDownloadFilename({
        bbFileHint: "Trabajo Final - Project Statement 1ASI0728_202620.docx",
        sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/xid-1_1",
        fallbackTitle: "ultraDocumentBody",
      }),
      "Trabajo Final - Project Statement 1ASI0728_202620.docx",
    );

    assert.equal(
      resolveDownloadFilename({
        finalUrl:
          "https://alt-5f0d0e6d23ee0.blackboard.com/bbcswebdav/pid-1/courses/1ASI0728/lectures/upc-pre-si728-software-architecture-review-part-1_v1.pdf",
        sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/pid-1/xid-1272697961_1",
        fallbackTitle: "S01|Recursos de aprendizaje",
        contentType: "application/pdf",
      }),
      "upc-pre-si728-software-architecture-review-part-1_v1.pdf",
    );

    assert.equal(
      resolveDownloadFilename({
        finalUrl: "https://prod02.files.blackboard.com/5f0d0e6d23ee0/69944196?X-Amz-Signature=abc",
        sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/courses/SI728/rubrics-v1.pdf",
        fallbackTitle: "Rubric",
      }),
      "rubrics-v1.pdf",
    );

    assert.equal(
      resolveDownloadFilename({
        sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/xid-999_1",
        fallbackTitle: "Sílabo del curso",
        contentType: "application/pdf; charset=utf-8",
      }),
      "Sílabo del curso.pdf",
    );

    assert.equal(
      resolveDownloadFilename({
        sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/xid-999_1",
        fallbackTitle: "Semana 01. Introducción",
        contentType: "application/pdf; charset=utf-8",
      }),
      "Semana 01. Introducción.pdf",
    );

    assert.equal(
      resolveDownloadFilename({
        sourceUrl: "https://aulavirtual.upc.edu.pe/bbcswebdav/xid-999_1",
        fallbackTitle: "ultraDocumentBody",
        contentType: "application/pdf",
      }),
      "file.pdf",
    );
  });

  it("blocks path traversal escapes in assertWithinRoot and AttemptWriter", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "bb-writer-sec-"));
    tempRoots.push(base);

    const attempt = await createAttemptDir(base, new Date(2026, 11, 18, 19, 30, 0));
    assert.match(path.basename(attempt), /^attempt_20261218_193000/);
    const writer = new AttemptWriter(attempt);

    assert.throws(() => assertWithinRoot(attempt, path.join(attempt, "../escape")), /Path traversal blocked/);
    await assert.rejects(() => writer.ensureDir("../escape"), /Path traversal blocked/);
    await assert.rejects(() => writer.writeUrlShortcut("01_Unit/../../etc", "link", "https://example.com"), /Path traversal blocked/);
    await assert.rejects(
      () => writer.writeUrlShortcut("01_Unit", "evil", "https://example.com\nIconFile=\\\\attacker\\share"),
      /Invalid or unsafe URL/,
    );
    await assert.rejects(
      () => writer.writeUrlShortcut("01_Unit", "evil", "file:///etc/passwd"),
      /Invalid or unsafe URL/,
    );
  });

  it("resolves filename collisions cleanly and commits .part files atomically without leftovers", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "bb-writer-ops-"));
    tempRoots.push(base);

    const attempt = await createAttemptDir(base);
    const writer = new AttemptWriter(attempt);

    const p1 = await writer.createPartFilePath("01_Info");
    await writeFile(p1, "hello-1");
    const rel1 = await writer.commitPartFile(p1, "01_Info", "guia.pdf");
    assert.equal(rel1, "01_Info/guia.pdf");

    const p2 = await writer.createPartFilePath("01_Info");
    await writeFile(p2, "hello-2");
    const rel2 = await writer.commitPartFile(p2, "01_Info", "guia.pdf");
    assert.equal(rel2, "01_Info/guia (1).pdf");

    const urlRel = await writer.writeUrlShortcut("01_Info", "00_E-Sílabo 2620", "https://u-planner.com/silabo");
    assert.equal(urlRel, "01_Info/00_E-Sílabo 2620.url");
    const urlText = await readFile(path.join(attempt, urlRel), "utf8");
    assert.equal(urlText, "[InternetShortcut]\nURL=https://u-planner.com/silabo\n");

    const files = await readdir(path.join(attempt, "01_Info"));
    assert.equal(files.some((f) => f.endsWith(".part")), false);
  });

  it("identifies image filenames, hashes files with SHA-256, moves files, and prunes empty parent dirs", async () => {
    assert.equal(isImageFilename("CABECERA---SEMANA.png"), true);
    assert.equal(isImageFilename("banner.JPG"), true);
    assert.equal(isImageFilename("Sesion 01.pdf"), false);
    assert.equal(isImageFilename("TA01.docx"), false);

    const base = await mkdtemp(path.join(os.tmpdir(), "bb-writer-dedupe-"));
    tempRoots.push(base);
    const attempt = await createAttemptDir(base);
    const writer = new AttemptWriter(attempt);

    const p1 = await writer.createPartFilePath("01_S1/00_Banner");
    await writeFile(p1, "SAME_IMAGE_BYTES");
    const rel1 = await writer.commitPartFile(p1, "01_S1/00_Banner", "banner.png");

    const p2 = await writer.createPartFilePath("02_S2/00_Banner");
    await writeFile(p2, "SAME_IMAGE_BYTES");
    const rel2 = await writer.commitPartFile(p2, "02_S2/00_Banner", "banner.png");

    const h1 = await writer.hashFileSha256(rel1);
    const h2 = await writer.hashFileSha256(rel2);
    assert.equal(h1, h2);
    assert.equal(h1.length, 64);

    const moved = await writer.moveFile(rel1, "_repeated_images", "banner.png");
    assert.equal(moved, "_repeated_images/banner.png");
    await writer.removeFileAndPruneEmptyDirs(rel2);

    const rootEntries = await readdir(attempt);
    assert.deepEqual(rootEntries.sort(), ["_repeated_images"]);
  });

  it("creates sanitized per-course attempt directories without duplicating course name or escaping outDir", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "bb-writer-course-"));
    tempRoots.push(base);

    const ts = new Date(2026, 11, 22, 21, 15, 0);
    const attempt = await createCourseAttemptDir(base, "Taller: Software / II ..", ts);

    assert.equal(path.basename(attempt), "attempt_20261222_211500");
    assert.equal(path.basename(path.dirname(attempt)), "Taller_ Software _ II");
    assert.equal(path.dirname(path.dirname(attempt)), path.resolve(base));

    const traversal = await createCourseAttemptDir(base, "..", ts);
    assert.equal(path.basename(path.dirname(traversal)), "course");
    assert.equal(path.dirname(path.dirname(traversal)), path.resolve(base));
  });

  it("expands leading ~ and strips outer quotes in expandUserPath without altering absolute or relative paths", () => {
    const fakeHome = "/home/tester";
    assert.equal(expandUserPath("~", fakeHome), "/home/tester");
    assert.equal(expandUserPath("~/Desktop/cursos", fakeHome), path.join(fakeHome, "Desktop/cursos"));
    assert.equal(expandUserPath("~\\Desktop\\cursos", fakeHome), path.join(fakeHome, "Desktop\\cursos"));
    assert.equal(expandUserPath(`"~/Cursos 2026"`, fakeHome), path.join(fakeHome, "Cursos 2026"));
    assert.equal(expandUserPath(`'D:\\Mis Cursos\\UPC'`, fakeHome), "D:\\Mis Cursos\\UPC");
    assert.equal(expandUserPath(`"D:\\Mis Cursos\\UPC"`, fakeHome), "D:\\Mis Cursos\\UPC");
    assert.equal(expandUserPath("/mnt/datos/cursos", fakeHome), "/mnt/datos/cursos");
    assert.equal(expandUserPath("./local-out", fakeHome), "./local-out");
  });
});
