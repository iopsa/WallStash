import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Icon media must fit each icon exactly: the box ratio comes from the
// file's own dimensions and the image carries no padding frame, so
// opaque icons (e.g. square JPGs) show no empty space around them.

const css = await readFile(new URL("../public/style.css", import.meta.url), "utf8");
const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(escaped + "\\s*\\{([^}]*)\\}"));
  assert.ok(match, `missing CSS rule for ${selector}`);
  return match[1];
}

test("icon card, tile, and preview boxes use the dynamic icon ratio", () => {
  for (const selector of [
    ".card-media.is-icon",
    ".icon-tile-media",
    ".detail-panel.is-icon .detail-preview",
  ]) {
    assert.match(
      ruleBody(selector),
      /aspect-ratio:\s*var\(--icon-ratio,\s*1 \/ 1\)/,
      selector,
    );
  }
});

test("icon images have no padding frame", () => {
  for (const selector of [
    ".card-media.is-icon img",
    ".icon-tile-media img",
    ".detail-panel.is-icon .detail-preview img",
  ]) {
    const body = ruleBody(selector);
    assert.match(body, /object-fit:\s*contain/, selector);
    assert.match(body, /padding:\s*0;/, selector);
    assert.doesNotMatch(body, /padding:\s*[1-9]/, selector);
  }
  // The old fixed frames that caused the empty space are gone.
  assert.doesNotMatch(css, /aspect-ratio:\s*4 \/ 3/);
});

test("detail preview height cap preserves the exact icon shape", () => {
  const body = ruleBody(".detail-panel.is-icon .detail-preview");
  assert.match(body, /width:\s*min\(100%,\s*calc\(\(100dvh - 40px\) \* var\(--icon-ratio-value, 1\)\)\)/);
  assert.match(css, /calc\(40dvh \* var\(--icon-ratio-value, 1\)\)/);
});

test("icon tile grid packs tiles of different heights without gaps", () => {
  assert.match(ruleBody(".icon-grid"), /columns:\s*120px/);
  assert.match(ruleBody(".icon-tile"), /break-inside:\s*avoid/);
});

test("app.js derives the ratio from part dimensions with a 1:1 fallback", () => {
  assert.match(app, /function iconRatio\(part\)/);
  assert.match(app, /css: "1 \/ 1", value: "1"/);
  assert.match(app, /--icon-ratio: " \+ ratio\.css/);
  // Card, tile, and detail preview all receive the ratio.
  assert.match(app, /iconRatioStyle\(cover\)/);
  assert.match(app, /iconRatioStyle\(part\)/);
  assert.match(app, /detailPreview\.style\.setProperty\("--icon-ratio"/);
});
