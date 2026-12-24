import assert from "node:assert/strict";
import test from "node:test";
import { CourseProgress, formatProgress } from "../src/progress.ts";

test("shows proportional progress without rounding up to completion", () => {
  assert.equal(formatProgress("a.pdf", 1024, 2048), "[##########----------] 50%  1.0 KiB / 2.0 KiB  a.pdf");
  assert.match(formatProgress("b", 999, 1000), /99%/);
  assert.match(formatProgress("b", 1000, 1000), /100%/);
});

test("shows bytes only for missing or unreliable lengths and strips controls", () => {
  assert.equal(formatProgress("a\rb", 42), "42 B  ab");
  assert.equal(formatProgress("b", 42, 20), "42 B  b");
});

test("keeps instant downloads below the original title and restores all files at finish", () => {
  const view = new CourseProgress();
  for (const name of ["a.pdf", "b.pdf", "c.pdf", "d.pdf"]) {
    view.update({ name, bytes: 42, total: 42 });
    view.update(null);
  }
  const title = "[1/2] Curso - 4 archivos";
  assert.ok(view.render(title).startsWith(title + "\n    b.pdf\n    ["));
  view.update({ name: "partial.pdf", bytes: 1, total: 2 });
  assert.match(view.render(title), /partial.pdf\n    .*50%/);
  view.update(null);
  const summary = view.render(title, true);
  assert.ok(summary.includes("a.pdf"));
  assert.equal(summary.match(/100%/g)?.length, 4);
  assert.ok(!summary.includes("partial.pdf"));
});
