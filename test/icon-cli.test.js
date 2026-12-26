import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectIconFiles, parseArgs } from "../scripts/upload.mjs";

test("upload CLI parses repeated --file flags", () => {
  const args = parseArgs([
    "--group", "App Icons",
    "--category", "Icon",
    "--file", "home.png",
    "--file", "settings.svg",
  ]);
  assert.equal(args.group, "App Icons");
  assert.deepEqual(args.file, ["home.png", "settings.svg"]);
});

test("collectIconFiles reads supported images from a folder, sorted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wallstash-icons-"));
  await writeFile(join(dir, "settings.svg"), "<svg/>");
  await writeFile(join(dir, "home.png"), "png");
  await writeFile(join(dir, "camera.jpg"), "jpg");
  await writeFile(join(dir, "notes.txt"), "ignore me");
  await writeFile(join(dir, ".hidden.png"), "ignore me too");
  await mkdir(join(dir, "nested"));
  await writeFile(join(dir, "nested", "deep.png"), "not recursive");

  const extraDir = await mkdtemp(join(tmpdir(), "wallstash-icons-extra-"));
  const extra = join(extraDir, "extra.webp");
  await writeFile(extra, "webp");
  const files = await collectIconFiles({ dir, file: [extra] });
  assert.deepEqual(
    files.map((f) => [f.name, f.mimeType]),
    [
      ["camera.jpg", "image/jpeg"],
      ["home.png", "image/png"],
      ["settings.svg", "image/svg+xml"],
      ["extra.webp", "image/webp"],
    ],
  );
  assert.ok(files.every((f) => f.slot === "icon"));
});
