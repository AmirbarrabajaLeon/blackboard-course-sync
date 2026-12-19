import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyContentHandler,
  extractExternalLinkUrl,
  extractRefsFromHtml,
  isBlackboardFile,
  parseContentDisposition,
  resolveDisplayTitle,
  ULTRA_DOCUMENT_BODY_TITLE,
} from "../src/parser.ts";
import type { BbChildrenResponse } from "../src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = "https://aulavirtual.upc.edu.pe";

describe("parser.ts — Real UPC fixtures & HTML/URL rules", () => {
  it("classifies all 10 real Level-1 nodes from 02_root_children.json", async () => {
    const raw = await readFile(path.join(__dirname, "fixtures/02_root_children.json"), "utf8");
    const data = JSON.parse(raw) as BbChildrenResponse;

    assert.equal(data.results.length, 10);

    const actions = data.results.map((node) => ({
      title: node.title,
      action: classifyContentHandler(node.contentHandler),
      extUrl: extractExternalLinkUrl(node),
    }));

    assert.deepEqual(actions[0], {
      title: "E-Sílabo 2620",
      action: { kind: "externallink" },
      extUrl:
        "https://upc-e2g-post.u-planner.com/assessment/public/syllabus/share-link?sectionCode=UG-202620_1ASI0728-16363",
    });

    for (const i of [1, 2, 3, 4, 5]) {
      assert.deepEqual(actions[i]?.action, { kind: "container" });
    }

    assert.deepEqual(actions[6]?.action, { kind: "omit", reason: "lti_tool_not_downloadable" });
    assert.deepEqual(actions[7]?.action, { kind: "omit", reason: "assessment_not_downloadable" });
    assert.deepEqual(actions[8]?.action, { kind: "omit", reason: "lti_tool_not_downloadable" });
    assert.deepEqual(actions[9]?.action, { kind: "omit", reason: "assessment_not_downloadable" });
  });

  it("extracts active href (not stale data-bbfile.resourceUrl) from 03_page_children.json", async () => {
    const raw = await readFile(path.join(__dirname, "fixtures/03_page_children.json"), "utf8");
    const data = JSON.parse(raw) as BbChildrenResponse;
    const docNode = data.results[0]!;

    assert.equal(docNode.title, ULTRA_DOCUMENT_BODY_TITLE);
    assert.equal(resolveDisplayTitle(docNode.title, "Trabajo Final - Project Statement"), "Trabajo Final - Project Statement");

    const seen = new Set<string>();
    const extracted = extractRefsFromHtml(docNode.body?.rawText, BASE_URL, seen);

    assert.equal(extracted.refs.length, 1);
    assert.equal(extracted.skippedDuplicates, 0);

    const ref = extracted.refs[0]!;
    // Active href has xid-1279365365_1; stale data-bbfile.resourceUrl had xid-1279201832_1
    assert.equal(
      ref.url,
      "https://aulavirtual.upc.edu.pe/bbcswebdav/pid-75360899-dt-content-rid-1279365365_1/xid-1279365365_1",
    );
    assert.equal(ref.url.includes("1279201832_1"), false);
    assert.equal(ref.filenameHint, "Trabajo Final - Project Statement 1ASI0728_202620.docx");
    assert.equal(ref.meta?.bbType, "attachment");
  });

  it("distinguishes internal /bbcswebdav/ files from external URLs in isBlackboardFile", () => {
    assert.equal(
      isBlackboardFile(
        "https://aulavirtual.upc.edu.pe/bbcswebdav/courses/SI728-RE/docs/upc-pre-202401-si728-final-project-rubrics-tf1-abet_v1.pdf",
        BASE_URL,
      ),
      true,
    );
    assert.equal(
      isBlackboardFile("/bbcswebdav/xid-123_1", BASE_URL),
      true,
    );
    assert.equal(
      isBlackboardFile("https://external.example.com/bbcswebdav/fake.pdf", BASE_URL),
      false,
    );
    assert.equal(
      isBlackboardFile("https://aulavirtual.upc.edu.pe/ultra/courses/_554430_1/outline", BASE_URL),
      false,
    );
  });

  it("ignores non-HTTP schemes, rejects deceptive URL anchor labels, extracts BB img[src], and deduplicates across sibling blocks", () => {
    const html = `
      <a href="mailto:prof@upc.edu.pe">Email</a>
      <a href="tel:+51999999999">Phone</a>
      <a href="#section-1">Anchor</a>
      <a href="javascript:void(0)">JS</a>
      <a href="/bbcswebdav/pid-1/xid-111_1">https://aulavirtual369.com</a>
      <img src="https://aulavirtual.upc.edu.pe/bbcswebdav/pid-1/diagram.png" alt="Diagrama" data-bbfile="{&quot;isDecorative&quot;:false}" />
      <img src="https://cdn.external.com/logo.png" alt="External Logo" />
    `;
    const seen = new Set<string>();
    const first = extractRefsFromHtml(html, BASE_URL, seen);
    assert.equal(first.refs.length, 2);
    assert.equal(first.refs[0]!.url, "https://aulavirtual.upc.edu.pe/bbcswebdav/pid-1/xid-111_1");
    assert.equal(first.refs[0]!.linkLabel, undefined);
    assert.equal(first.refs[1]!.url, "https://aulavirtual.upc.edu.pe/bbcswebdav/pid-1/diagram.png");
    assert.equal(first.refs[1]!.filenameHint, "Diagrama");
    assert.equal(first.refs[1]!.meta?.bbType, "image");
    assert.equal(first.refs[1]!.meta?.isDecorative, false);

    // Sibling block referencing same URLs should deduplicate cleanly
    const second = extractRefsFromHtml(
      `<a href="https://aulavirtual.upc.edu.pe/bbcswebdav/pid-1/xid-111_1">Dupe</a>`,
      BASE_URL,
      seen,
    );
    assert.equal(second.refs.length, 0);
    assert.equal(second.skippedDuplicates, 1);
  });

  it("handles unknown contentHandler defensively via catch-all without throwing", () => {
    assert.deepEqual(classifyContentHandler("resource/x-bb-file"), {
      kind: "omit",
      reason: "unsupported_handler:resource/x-bb-file",
    });
    assert.deepEqual(classifyContentHandler("resource/x-bb-folder"), { kind: "container" });
  });

  it("parses Content-Disposition preferring RFC 5987 filename* (with or without language tag) and stripping path traversal", () => {
    assert.equal(
      parseContentDisposition(`attachment; filename="fallback.doc"; filename*=UTF-8''Plantilla%20WBS.doc`),
      "Plantilla WBS.doc",
    );
    assert.equal(
      parseContentDisposition(`attachment; filename="fallback.pdf"; filename*=UTF-8'es-PE'Gu%C3%ADa%20N%C2%B01.pdf`),
      "Guía N°1.pdf",
    );
    assert.equal(
      parseContentDisposition(`attachment; filename="../../etc/evil.sh"`),
      "evil.sh",
    );
    assert.equal(parseContentDisposition(undefined), null);
  });
});
