#!/usr/bin/env node
// WallStash upload client. There is no upload UI on the site; this CLI talks
// to the password-locked admin API, then uploads each file directly to Google
// Drive (bytes never pass through the Worker).
//
// The admin password is read from the WALLSTASH_ADMIN_PASSWORD environment
// variable only — never pass it as a CLI argument (shell history).
//
// Example:
//   WALLSTASH_ADMIN_PASSWORD='…' node scripts/upload.mjs \
//     --url https://wallstash.example.workers.dev \
//     --group "Saturn Kronos" --category Space \
//     --desktop-1 "Sol - Saturn Left.jpg" \
//     --desktop-2 "Sol - Saturn Center.jpg" \
//     --desktop-3 "Sol - Saturn Right.jpg" \
//     --mobile "Sol - Saturn Mobile.jpg"
//
// Local file names are preserved in Drive and on download; the slot is
// recorded separately by the Worker.
//
// A new group needs --desktop-1, --desktop-2 and --mobile. For a group
// that already exists any subset of empty slots may be uploaded, e.g. a
// single replacement part after scripts/delete.mjs removed the old one;
// the API enforces both rules.

import { open, stat } from "node:fs/promises";
import { basename, extname } from "node:path";

const CHUNK_BYTES = 8 * 1024 * 1024; // multiple of 256 KiB, per Drive rules
const MAX_BYTES = 50 * 1024 * 1024;
const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
};
const SLOTS = ["desktop-1", "desktop-2", "desktop-3", "mobile"];

function usage(message) {
  if (message) console.error(`Error: ${message}\n`);
  console.error(
    "Usage: WALLSTASH_ADMIN_PASSWORD=… node scripts/upload.mjs --url <site> " +
      '--group "<name>" [--category "<name>"] [--desktop-1 <file>] ' +
      "[--desktop-2 <file>] [--desktop-3 <file>] [--mobile <file>]\n" +
      "  (new group: desktop-1, desktop-2 and mobile required; " +
      "existing group: any empty slots)",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith("--")) usage(`unexpected argument: ${flag}`);
    const value = argv[i + 1];
    if (value == null || value.startsWith("--")) usage(`missing value for ${flag}`);
    args[flag.slice(2)] = value;
    i += 1;
  }
  return args;
}

async function describeFile(slot, path) {
  const mimeType = MIME_BY_EXT[extname(path).toLowerCase()];
  if (!mimeType) usage(`${slot}: unsupported image type (${path})`);
  let info;
  try {
    info = await stat(path);
  } catch {
    usage(`${slot}: file not found (${path})`);
  }
  if (!info.isFile() || info.size <= 0) usage(`${slot}: empty file (${path})`);
  if (info.size > MAX_BYTES) usage(`${slot}: larger than 50 MB (${path})`);
  return { slot, path, name: basename(path), mimeType, size: info.size };
}

async function adminPost(baseUrl, password, path, body) {
  const res = await fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-admin-password": password,
    },
    body: JSON.stringify(body ?? {}),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON error body; status alone is enough to report.
  }
  if (!res.ok) {
    const detail = data?.message || data?.error || res.statusText;
    const slots = data?.slots ? ` (${data.slots.join(", ")})` : "";
    throw new Error(`${path} failed: HTTP ${res.status} ${detail}${slots}`);
  }
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function uploadFile(file, sessionUrl) {
  const handle = await open(file.path, "r");
  try {
    let offset = 0;
    let failures = 0;
    while (offset < file.size) {
      const length = Math.min(CHUNK_BYTES, file.size - offset);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw new Error(`${file.slot}: short read`);
      let res;
      try {
        res = await fetch(sessionUrl, {
          method: "PUT",
          headers: {
            "content-type": file.mimeType,
            "content-length": String(length),
            "content-range": `bytes ${offset}-${offset + length - 1}/${file.size}`,
          },
          body: buffer,
        });
      } catch (err) {
        failures += 1;
        if (failures > 3) throw new Error(`${file.slot}: network error (${err.message})`);
        await sleep(1000 * failures);
        continue;
      }
      if (res.status === 200 || res.status === 201) {
        offset = file.size;
      } else if (res.status === 308) {
        failures = 0;
        const range = res.headers.get("range"); // e.g. bytes=0-8388607
        const confirmed = range?.match(/-(\d+)$/)?.[1];
        offset = confirmed != null ? Number(confirmed) + 1 : offset + length;
      } else if (res.status >= 500 && failures < 3) {
        failures += 1;
        await sleep(1000 * failures);
        continue;
      } else {
        throw new Error(`${file.slot}: Drive upload failed: HTTP ${res.status}`);
      }
      const pct = Math.round((offset / file.size) * 100);
      process.stdout.write(`\r${file.slot}: ${pct}%   `);
    }
    process.stdout.write(`\r${file.slot}: done\n`);
  } finally {
    await handle.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const password = process.env.WALLSTASH_ADMIN_PASSWORD;
  if (!password) usage("WALLSTASH_ADMIN_PASSWORD is not set");
  const baseUrl = args.url || process.env.WALLSTASH_URL;
  if (!baseUrl) usage("--url is required (or set WALLSTASH_URL)");
  if (!args.group) usage("--group is required");
  if (!SLOTS.some((slot) => args[slot])) {
    usage("at least one slot file is required (--desktop-1/2/3 or --mobile)");
  }

  const files = [];
  for (const slot of SLOTS) {
    if (args[slot]) files.push(await describeFile(slot, args[slot]));
  }

  const init = await adminPost(baseUrl, password, "/api/admin/uploads/init", {
    groupName: args.group,
    category: args.category || "",
    files: files.map(({ slot, name, mimeType, size }) => ({
      slot,
      name,
      mimeType,
      size,
    })),
  });
  console.log(
    `Group "${init.group.name}" (${init.group.category}) ready; uploading directly to Google Drive…`,
  );

  const sessions = new Map(init.uploads.map((u) => [u.slot, u.sessionUrl]));
  for (const file of files) {
    const sessionUrl = sessions.get(file.slot);
    if (!sessionUrl) throw new Error(`no upload session returned for ${file.slot}`);
    await uploadFile(file, sessionUrl);
  }

  await adminPost(baseUrl, password, "/api/admin/uploads/complete", {});
  console.log("Upload complete. The group should now appear in the gallery.");
}

main().catch((err) => {
  console.error(`\nFailed: ${err.message}`);
  process.exit(1);
});
