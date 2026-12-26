#!/usr/bin/env node
// WallStash delete client. There is no delete UI on the site; this CLI
// talks to the password-locked admin API. Deleting moves the group folder
// (or a single part file) to the Google Drive Trash — it is not permanent
// and can be restored from Drive.
//
// The admin password is read from the WALLSTASH_ADMIN_PASSWORD environment
// variable only — never pass it as a CLI argument (shell history).
//
// Examples:
//   # Delete a whole group:
//   WALLSTASH_ADMIN_PASSWORD=... node scripts/delete.mjs \
//     --url https://wallstash.example.workers.dev \
//     --group "Saturn Kronos" --category Space \
//     --confirm "Saturn Kronos"
//
//   # Delete one icon from an Icon collection, by file name:
//   WALLSTASH_ADMIN_PASSWORD='…' node scripts/delete.mjs \
//     --url https://wallstash.example.workers.dev \
//     --group "App Icons" --category Icon \
//     --file "settings.svg" --confirm "App Icons"
//
//   # Delete one part (slot) of a wallpaper group, e.g. before uploading
//   # a replacement with scripts/upload.mjs:
//   WALLSTASH_ADMIN_PASSWORD=... node scripts/delete.mjs \
//     --url https://wallstash.example.workers.dev \
//     --group "Saturn Kronos" --category Space \
//     --slot desktop-1 --confirm "Saturn Kronos"
//
// --confirm must repeat the group name exactly; the CLI refuses to run
// otherwise, before any request is made.

const SLOTS = ["desktop-1", "desktop-2", "desktop-3", "mobile"];

function usage(message) {
  if (message) console.error(`Error: ${message}\n`);
  console.error(
    "Usage: WALLSTASH_ADMIN_PASSWORD=... node scripts/delete.mjs " +
      "--url <site> --group \"<name>\" [--category \"<name>\"] " +
      "[--slot desktop-1|desktop-2|desktop-3|mobile | --file \"<file name>\"] " +
      "--confirm \"<name>\"\n" +
      "  (without --slot/--file the whole group is trashed; --confirm must " +
      "exactly repeat --group)",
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
    const extra = data?.categories
      ? ` (categories: ${data.categories.join(", ")})`
      : "";
    throw new Error(`${path} failed: HTTP ${res.status} ${detail}${extra}`);
  }
  return data;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.group) usage("--group is required");
  if (!args.confirm) usage("--confirm is required");
  if (args.confirm !== args.group) {
    usage("--confirm must exactly repeat the --group name; nothing was deleted");
  }
  if (args.slot && !SLOTS.includes(args.slot)) {
    usage(`--slot must be one of: ${SLOTS.join(", ")}`);
  }
  if (args.slot && args.file) {
    usage("use either --slot or --file, not both");
  }
  const password = process.env.WALLSTASH_ADMIN_PASSWORD;
  if (!password) usage("WALLSTASH_ADMIN_PASSWORD is not set");
  const baseUrl = args.url || process.env.WALLSTASH_URL;
  if (!baseUrl) usage("--url is required (or set WALLSTASH_URL)");

  const body = {
    groupName: args.group,
    category: args.category || "",
    confirmName: args.confirm,
  };
  if (args.slot || args.file) {
    const data = await adminPost(baseUrl, password, "/api/admin/parts/delete", {
      ...body,
      ...(args.slot ? { slot: args.slot } : { fileName: args.file }),
    });
    const what = data.part.slot
      ? `${data.part.slot} "${data.part.name}"`
      : `"${data.part.name}"`;
    console.log(
      `Trashed ${what} from group ` +
        `"${data.group.name}" (${data.group.category}). ` +
        "It can be restored from the Google Drive Trash.",
    );
  } else {
    const data = await adminPost(baseUrl, password, "/api/admin/groups/delete", body);
    console.log(
      `Trashed group "${data.group.name}" (${data.group.category}). ` +
        "It can be restored from the Google Drive Trash.",
    );
  }
}

main().catch((err) => {
  console.error(`\nFailed: ${err.message}`);
  process.exit(1);
});
