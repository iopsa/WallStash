import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest, _clearCaches } from "../src/index.js";

const ENV = {
  GOOGLE_CLIENT_ID: "test-client-id",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  GOOGLE_REFRESH_TOKEN: "test-refresh-token",
  ROOT_FOLDER_ID: "rootFolderId123",
  ADMIN_PASSWORD: "correct horse battery staple",
};
const FOLDER = "application/vnd.google-apps.folder";
const DEPS = { authDelayMs: 0 };

function driveFile(id, name, mimeType, extra = {}) {
  return {
    id,
    name,
    mimeType,
    size: "2048",
    createdTime: "2026-12-01T00:00:00.000Z",
    modifiedTime: "2026-12-02T00:00:00.000Z",
    imageMediaMetadata: { width: 1920, height: 1080 },
    ...extra,
  };
}

// Stateful mock Drive: children map + folder creation + resumable sessions.
function mockDrive(seed = {}) {
  const children = new Map(
    Object.entries(seed).map(([k, v]) => [k, [...v]]),
  );
  const sessions = [];
  const created = [];
  const trashed = [];
  let counter = 0;
  let listCalls = 0;

  const fetchImpl = async (url, options = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "test-access-token", expires_in: 3600 });
    }
    if (u.pathname === "/upload/drive/v3/files") {
      counter += 1;
      sessions.push({
        headers: new Headers(options.headers),
        body: JSON.parse(options.body),
        params: u.searchParams,
      });
      return new Response(null, {
        status: 200,
        headers: { location: `https://upload.example/session/${counter}` },
      });
    }
    if (u.pathname === "/drive/v3/files" && (options.method || "GET") === "POST") {
      const body = JSON.parse(options.body);
      counter += 1;
      const folder = driveFile(`createdFolder${counter}`, body.name, FOLDER);
      created.push({ ...body, id: folder.id });
      const parent = body.parents[0];
      children.set(parent, [...(children.get(parent) || []), folder]);
      children.set(folder.id, []);
      return Response.json({ id: folder.id, name: body.name });
    }
    const fileMatch = u.pathname.match(/^\/drive\/v3\/files\/(.+)$/);
    if (fileMatch && (options.method || "GET") === "PATCH") {
      const id = decodeURIComponent(fileMatch[1]);
      const body = JSON.parse(options.body);
      trashed.push({ id, body });
      if (body.trashed) {
        for (const [parent, files] of children) {
          children.set(parent, files.filter((f) => f.id !== id));
        }
        children.delete(id);
      }
      return Response.json({ id, trashed: Boolean(body.trashed) });
    }
    if (u.pathname === "/drive/v3/files") {
      listCalls += 1;
      const q = u.searchParams.get("q") || "";
      const parent = q.match(/'([^']+)' in parents/)?.[1];
      let files = children.get(parent) || [];
      const nameMatch = q.match(/name = '((?:\\'|[^'])*)'/);
      if (nameMatch) {
        const name = nameMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
        files = files.filter((f) => f.name === name && f.mimeType === FOLDER);
      }
      return Response.json({ files });
    }
    return new Response("unexpected", { status: 500 });
  };

  return {
    fetchImpl,
    sessions,
    created,
    trashed,
    children,
    get listCalls() {
      return listCalls;
    },
  };
}

function adminReq(path, body, password) {
  const headers = { "content-type": "application/json" };
  if (password != null) headers["x-admin-password"] = password;
  headers.origin = "https://wallstash.example";
  return new Request(`https://wallstash.example${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
  });
}

const VALID_BODY = {
  groupName: "Misty Lake",
  category: "Nature",
  files: [
    { slot: "desktop-1", name: "a.jpg", mimeType: "image/jpeg", size: 1000 },
    { slot: "desktop-2", name: "b.png", mimeType: "image/png", size: 2000 },
    { slot: "mobile", name: "c.webp", mimeType: "image/webp", size: 500 },
  ],
};

test("admin endpoints reject missing and wrong passwords", async () => {
  _clearCaches();
  const drive = mockDrive();
  for (const password of [null, "wrong password"]) {
    const res = await handleRequest(
      adminReq("/api/admin/uploads/init", VALID_BODY, password),
      ENV,
      { fetch: drive.fetchImpl, ...DEPS },
    );
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized" });
  }
  assert.equal(drive.created.length, 0);
  assert.equal(drive.sessions.length, 0);
});

test("admin endpoints return 503 when ADMIN_PASSWORD is unset", async () => {
  _clearCaches();
  const { ADMIN_PASSWORD, ...env } = ENV;
  const res = await handleRequest(
    adminReq("/api/admin/uploads/init", VALID_BODY, "anything"),
    env,
    { fetch: mockDrive().fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "not_configured" });
});

test("init creates category and group folders and resumable sessions", async () => {
  _clearCaches();
  const drive = mockDrive({ rootFolderId123: [] });
  const res = await handleRequest(
    adminReq("/api/admin/uploads/init", VALID_BODY, ENV.ADMIN_PASSWORD),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.group.name, "Misty Lake");
  assert.equal(data.group.category, "Nature");
  assert.equal(data.uploads.length, 3);
  assert.ok(data.uploads.every((u) => u.sessionUrl.startsWith("https://upload.example/")));

  // Category under root, group under category.
  assert.equal(drive.created.length, 2);
  assert.equal(drive.created[0].name, "Nature");
  assert.deepEqual(drive.created[0].parents, ["rootFolderId123"]);
  assert.equal(drive.created[1].name, "Misty Lake");
  assert.deepEqual(drive.created[1].parents, [drive.created[0].id]);

  // Session metadata: original names preserved, slot in appProperties,
  // group parent, upload headers, Origin.
  assert.deepEqual(
    drive.sessions.map((s) => s.body.name),
    ["a.jpg", "b.png", "c.webp"],
  );
  assert.deepEqual(
    drive.sessions.map((s) => s.body.appProperties),
    [
      { wallstashSlot: "desktop-1" },
      { wallstashSlot: "desktop-2" },
      { wallstashSlot: "mobile" },
    ],
  );
  assert.deepEqual(
    data.uploads.map((u) => u.name),
    ["a.jpg", "b.png", "c.webp"],
  );
  for (const session of drive.sessions) {
    assert.deepEqual(session.body.parents, [drive.created[1].id]);
    assert.equal(session.params.get("uploadType"), "resumable");
    assert.equal(session.headers.get("origin"), "https://wallstash.example");
  }
  assert.equal(drive.sessions[0].headers.get("x-upload-content-type"), "image/jpeg");
  assert.equal(drive.sessions[0].headers.get("x-upload-content-length"), "1000");
});

test("init preserves free-form names like Sol - Saturn Left.jpg", async () => {
  _clearCaches();
  const drive = mockDrive({ rootFolderId123: [] });
  const body = {
    groupName: "Saturn Kronos",
    category: "Space",
    files: [
      { slot: "desktop-1", name: "Sol - Saturn Left.jpg", mimeType: "image/jpeg", size: 1000 },
      { slot: "desktop-2", name: "Sol - Saturn Center.jpg", mimeType: "image/jpeg", size: 1000 },
      { slot: "desktop-3", name: "Sol - Saturn Right.jpeg", mimeType: "image/jpeg", size: 1000 },
      { slot: "mobile", name: "Sol - Saturn Mobile.jpg", mimeType: "image/jpeg", size: 1000 },
    ],
  };
  const res = await handleRequest(
    adminReq("/api/admin/uploads/init", body, ENV.ADMIN_PASSWORD),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(
    data.uploads.map((u) => [u.slot, u.name]),
    body.files.map((f) => [f.slot, f.name]),
  );
  assert.deepEqual(
    drive.sessions.map((s) => s.body.name),
    body.files.map((f) => f.name),
  );
  assert.deepEqual(
    drive.sessions.map((s) => s.body.appProperties.wallstashSlot),
    ["desktop-1", "desktop-2", "desktop-3", "mobile"],
  );
});

test("init without category puts the group directly under root", async () => {
  _clearCaches();
  const drive = mockDrive({ rootFolderId123: [] });
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      { ...VALID_BODY, category: "" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.group.category, "General");
  assert.equal(drive.created.length, 1);
  assert.deepEqual(drive.created[0].parents, ["rootFolderId123"]);
});

test("init refuses slots that are already filled with 409", async () => {
  _clearCaches();
  const drive = mockDrive({
    rootFolderId123: [driveFile("groupExisting01", "Misty Lake", FOLDER)],
    groupExisting01: [driveFile("imgExisting0001", "desktop-1.jpg", "image/jpeg")],
  });
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      { ...VALID_BODY, category: "" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 409);
  const data = await res.json();
  assert.equal(data.error, "slot_exists");
  assert.deepEqual(data.slots, ["desktop-1"]);
  assert.equal(drive.sessions.length, 0);
});

test("init refuses a slot filled via appProperties under a free-form name", async () => {
  _clearCaches();
  const drive = mockDrive({
    rootFolderId123: [driveFile("groupExisting01", "Saturn Kronos", FOLDER)],
    groupExisting01: [
      driveFile("imgExisting0001", "Sol - Saturn Left.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-1" },
      }),
    ],
  });
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      { ...VALID_BODY, groupName: "Saturn Kronos", category: "" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 409);
  const data = await res.json();
  assert.equal(data.error, "slot_exists");
  assert.deepEqual(data.slots, ["desktop-1"]);
  assert.equal(drive.sessions.length, 0);
});

test("init validates names, slots, types and sizes", async () => {
  _clearCaches();
  const drive = mockDrive({ rootFolderId123: [] });
  const badBodies = [
    { ...VALID_BODY, groupName: "a/b" },
    { ...VALID_BODY, groupName: "  " },
    { ...VALID_BODY, category: "../etc" },
    { ...VALID_BODY, files: VALID_BODY.files.slice(0, 2) }, // no mobile
    {
      ...VALID_BODY,
      files: VALID_BODY.files.map((f) =>
        f.slot === "mobile" ? { ...f, mimeType: "image/gif" } : f,
      ),
    },
    {
      ...VALID_BODY,
      files: VALID_BODY.files.map((f) =>
        f.slot === "desktop-1" ? { ...f, size: 51 * 1024 * 1024 } : f,
      ),
    },
    {
      ...VALID_BODY,
      files: [...VALID_BODY.files, { ...VALID_BODY.files[0] }], // duplicate slot
    },
    // File names: path traversal, separators, control chars, extension
    // mismatch, overlong, missing, and duplicates are all refused.
    ...[
      "../evil.jpg",
      "a/b.jpg",
      "a\\b.jpg",
      "bad\u0001name.jpg",
      "wrong.png",
      `${"x".repeat(130)}.jpg`,
      "",
      undefined,
    ].map((name) => ({
      ...VALID_BODY,
      files: VALID_BODY.files.map((f) =>
        f.slot === "desktop-1" ? { ...f, name } : f,
      ),
    })),
    {
      ...VALID_BODY,
      files: VALID_BODY.files.map((f) =>
        f.slot === "desktop-2" ? { ...f, name: "A.JPG" } : f,
      ),
    },
  ];
  for (const body of badBodies) {
    const res = await handleRequest(
      adminReq("/api/admin/uploads/init", body, ENV.ADMIN_PASSWORD),
      ENV,
      { fetch: drive.fetchImpl, ...DEPS },
    );
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(drive.sessions.length, 0);
});

test("complete invalidates the cached index", async () => {
  _clearCaches();
  const drive = mockDrive({
    rootFolderId123: [driveFile("groupLoose00001", "Loose Ends", FOLDER)],
    groupLoose00001: [driveFile("imgWide00000001", "desktop-1.jpg", "image/jpeg")],
  });
  const deps = { fetch: drive.fetchImpl, ...DEPS };

  const first = await handleRequest(
    new Request("https://wallstash.example/api/wallpapers"),
    ENV,
    deps,
  );
  assert.equal(first.status, 200);
  const callsAfterFirst = drive.listCalls;

  // Second read is served from the in-memory index.
  await handleRequest(new Request("https://wallstash.example/api/wallpapers"), ENV, deps);
  assert.equal(drive.listCalls, callsAfterFirst);

  const done = await handleRequest(
    adminReq("/api/admin/uploads/complete", {}, ENV.ADMIN_PASSWORD),
    ENV,
    deps,
  );
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { ok: true });

  await handleRequest(new Request("https://wallstash.example/api/wallpapers"), ENV, deps);
  assert.ok(drive.listCalls > callsAfterFirst);
});

// --- Delete + replacement upload -------------------------------------------

function seededGroupDrive() {
  return mockDrive({
    rootFolderId123: [driveFile("categorySpace01", "Space", FOLDER)],
    categorySpace01: [driveFile("groupSaturn0001", "Saturn Kronos", FOLDER)],
    groupSaturn0001: [
      driveFile("imgLeft00000001", "Sol - Saturn Left.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-1" },
      }),
      driveFile("imgCenter000001", "Sol - Saturn Center.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-2" },
      }),
      driveFile("imgMobile000001", "Sol - Saturn Mobile.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "mobile" },
        imageMediaMetadata: { width: 921, height: 2048 },
      }),
    ],
  });
}

test("delete endpoints reject missing and wrong passwords", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  for (const path of ["/api/admin/groups/delete", "/api/admin/parts/delete"]) {
    for (const password of [null, "wrong password"]) {
      const res = await handleRequest(
        adminReq(
          path,
          {
            groupName: "Saturn Kronos",
            category: "Space",
            slot: "desktop-1",
            confirmName: "Saturn Kronos",
          },
          password,
        ),
        ENV,
        { fetch: drive.fetchImpl, ...DEPS },
      );
      assert.equal(res.status, 401, path);
      assert.deepEqual(await res.json(), { error: "unauthorized" });
    }
  }
  assert.equal(drive.trashed.length, 0);
});

test("delete refuses a confirmName that does not match exactly", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  for (const [path, extra] of [
    ["/api/admin/groups/delete", {}],
    ["/api/admin/parts/delete", { slot: "desktop-1" }],
  ]) {
    const res = await handleRequest(
      adminReq(
        path,
        {
          groupName: "Saturn Kronos",
          category: "Space",
          confirmName: "Saturn",
          ...extra,
        },
        ENV.ADMIN_PASSWORD,
      ),
      ENV,
      { fetch: drive.fetchImpl, ...DEPS },
    );
    assert.equal(res.status, 400, path);
  }
  assert.equal(drive.trashed.length, 0);
});

test("group delete trashes the group folder and invalidates the index", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  const deps = { fetch: drive.fetchImpl, ...DEPS };

  const first = await handleRequest(
    new Request("https://wallstash.example/api/wallpapers"),
    ENV,
    deps,
  );
  assert.equal((await first.json()).groups.length, 1);
  const callsAfterFirst = drive.listCalls;

  const res = await handleRequest(
    adminReq(
      "/api/admin/groups/delete",
      { groupName: "Saturn Kronos", category: "Space", confirmName: "Saturn Kronos" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    trashed: true,
    group: { name: "Saturn Kronos", category: "Space" },
  });
  assert.deepEqual(drive.trashed, [
    { id: "groupSaturn0001", body: { trashed: true } },
  ]);

  // The cached index was invalidated: the next read rescans and the
  // group is gone from the gallery.
  const after = await handleRequest(
    new Request("https://wallstash.example/api/wallpapers"),
    ENV,
    deps,
  );
  assert.ok(drive.listCalls > callsAfterFirst);
  assert.deepEqual((await after.json()).groups, []);
});

test("group delete finds root-level groups as General", async () => {
  _clearCaches();
  const drive = mockDrive({
    rootFolderId123: [driveFile("groupLoose00001", "Loose Ends", FOLDER)],
    groupLoose00001: [driveFile("imgWide00000001", "desktop-1.jpg", "image/jpeg")],
  });
  const res = await handleRequest(
    adminReq(
      "/api/admin/groups/delete",
      { groupName: "Loose Ends", confirmName: "Loose Ends" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).group, {
    name: "Loose Ends",
    category: "General",
  });
  assert.deepEqual(drive.trashed.map((t) => t.id), ["groupLoose00001"]);
});

test("group delete returns 404 when the group does not exist", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  const res = await handleRequest(
    adminReq(
      "/api/admin/groups/delete",
      { groupName: "Nope", confirmName: "Nope" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "group_not_found" });
  assert.equal(drive.trashed.length, 0);
});

test("group delete returns 409 when the name is ambiguous", async () => {
  _clearCaches();
  const drive = mockDrive({
    rootFolderId123: [
      driveFile("categorySpace01", "Space", FOLDER),
      driveFile("categoryNature1", "Nature", FOLDER),
    ],
    categorySpace01: [driveFile("groupTwin000001", "Twin Peaks", FOLDER)],
    categoryNature1: [driveFile("groupTwin000002", "Twin Peaks", FOLDER)],
    groupTwin000001: [driveFile("imgTwin00000001", "a.jpg", "image/jpeg")],
    groupTwin000002: [driveFile("imgTwin00000002", "b.jpg", "image/jpeg")],
  });
  const deps = { fetch: drive.fetchImpl, ...DEPS };
  const res = await handleRequest(
    adminReq(
      "/api/admin/groups/delete",
      { groupName: "Twin Peaks", confirmName: "Twin Peaks" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(res.status, 409);
  const data = await res.json();
  assert.equal(data.error, "ambiguous_group");
  assert.deepEqual(data.categories.sort(), ["Nature", "Space"]);
  assert.equal(drive.trashed.length, 0);

  // Naming the category disambiguates.
  const ok = await handleRequest(
    adminReq(
      "/api/admin/groups/delete",
      { groupName: "Twin Peaks", category: "Nature", confirmName: "Twin Peaks" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(drive.trashed.map((t) => t.id), ["groupTwin000002"]);
});

test("part delete trashes only that slot's file", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  const res = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      {
        groupName: "Saturn Kronos",
        category: "Space",
        slot: "desktop-1",
        confirmName: "Saturn Kronos",
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    trashed: true,
    group: { name: "Saturn Kronos", category: "Space" },
    part: { slot: "desktop-1", name: "Sol - Saturn Left.jpg" },
  });
  assert.deepEqual(drive.trashed, [
    { id: "imgLeft00000001", body: { trashed: true } },
  ]);
  assert.deepEqual(
    drive.children.get("groupSaturn0001").map((f) => f.id).sort(),
    ["imgCenter000001", "imgMobile000001"],
  );
});

test("part delete returns 404 for an empty slot and 400 for a bad slot", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  const deps = { fetch: drive.fetchImpl, ...DEPS };
  const missing = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      {
        groupName: "Saturn Kronos",
        category: "Space",
        slot: "desktop-3",
        confirmName: "Saturn Kronos",
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "part_not_found" });

  const bad = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      {
        groupName: "Saturn Kronos",
        category: "Space",
        slot: "desktop-9",
        confirmName: "Saturn Kronos",
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(bad.status, 400);
  assert.equal(drive.trashed.length, 0);
});

test("init accepts a subset upload into an existing group", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      {
        groupName: "Saturn Kronos",
        category: "Space",
        files: [
          {
            slot: "desktop-3",
            name: "Sol - Saturn Right.jpg",
            mimeType: "image/jpeg",
            size: 1000,
          },
        ],
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.uploads.length, 1);
  assert.equal(data.uploads[0].slot, "desktop-3");
  assert.equal(drive.created.length, 0);
  assert.deepEqual(drive.sessions[0].body.parents, ["groupSaturn0001"]);
});

test("init rejects a subset upload for a brand-new group", async () => {
  _clearCaches();
  const drive = mockDrive({ rootFolderId123: [] });
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      {
        groupName: "Brand New",
        category: "Space",
        files: [
          { slot: "desktop-1", name: "a.jpg", mimeType: "image/jpeg", size: 1000 },
        ],
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.error, "missing_required_slots");
  assert.deepEqual(data.slots, ["desktop-2", "mobile"]);
  // Nothing was created for the rejected group.
  assert.equal(drive.created.length, 0);
  assert.equal(drive.sessions.length, 0);
});

test("init still refuses a filled slot on a subset upload", async () => {
  _clearCaches();
  const drive = seededGroupDrive();
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      {
        groupName: "Saturn Kronos",
        category: "Space",
        files: [
          {
            slot: "desktop-1",
            name: "Sol - Saturn Left v2.jpg",
            mimeType: "image/jpeg",
            size: 1000,
          },
        ],
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "slot_exists");
  assert.equal(drive.sessions.length, 0);
});

// --- Icon collections ------------------------------------------------------

const ICON_FILES = [
  { name: "home.png", mimeType: "image/png", size: 1000 },
  { name: "settings.svg", mimeType: "image/svg+xml", size: 800 },
  { name: "camera.jpg", mimeType: "image/jpeg", size: 2000 },
  { name: "mail.webp", mimeType: "image/webp", size: 900 },
  { name: "music.avif", mimeType: "image/avif", size: 1100 },
  { name: "maps.jpeg", mimeType: "image/jpeg", size: 1200 },
];

function seededIconDrive() {
  return mockDrive({
    rootFolderId123: [driveFile("categoryIcon001", "icon", FOLDER)],
    categoryIcon001: [driveFile("groupIcons00001", "App Icons", FOLDER)],
    groupIcons00001: [
      driveFile("iconHome0000001", "home.png", "image/png", {
        appProperties: { wallstashKind: "icon" },
      }),
      driveFile("iconSettings001", "settings.svg", "image/svg+xml", {
        appProperties: { wallstashKind: "icon" },
      }),
    ],
  });
}

test("init uploads many mixed-format icons into one new Icon group", async () => {
  _clearCaches();
  const drive = mockDrive({ rootFolderId123: [] });
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      { groupName: "App Icons", category: "icon", files: ICON_FILES },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.group.category, "Icon");
  assert.equal(data.group.type, "icon");
  assert.equal(data.uploads.length, 6);
  assert.deepEqual(
    data.uploads.map((u) => u.name),
    ICON_FILES.map((f) => f.name),
  );
  assert.ok(data.uploads.every((u) => u.slot === "icon"));
  // Canonical category folder, group folder tagged as an icon collection.
  assert.equal(drive.created[0].name, "Icon");
  assert.equal(drive.created[1].name, "App Icons");
  assert.deepEqual(drive.created[1].appProperties, { wallstashKind: "icon" });
  assert.deepEqual(
    drive.sessions.map((s) => s.body.appProperties),
    ICON_FILES.map(() => ({ wallstashKind: "icon" })),
  );
  assert.equal(
    drive.sessions[1].headers.get("x-upload-content-type"),
    "image/svg+xml",
  );
});

test("init adds icons to an existing Icon group under any category casing", async () => {
  _clearCaches();
  const drive = seededIconDrive();
  const res = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      {
        groupName: "App Icons",
        category: "ICON",
        files: [
          { name: "camera.jpg", mimeType: "image/jpeg", size: 2000 },
          { name: "mail.webp", mimeType: "image/webp", size: 900 },
        ],
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  assert.equal(drive.created.length, 0);
  assert.equal(drive.sessions.length, 2);
  for (const session of drive.sessions) {
    assert.deepEqual(session.body.parents, ["groupIcons00001"]);
  }
});

test("init refuses duplicate icon names with 409 and the conflicting names", async () => {
  _clearCaches();
  const drive = seededIconDrive();
  const deps = { fetch: drive.fetchImpl, ...DEPS };

  // Name already in the group.
  const existing = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      {
        groupName: "App Icons",
        category: "Icon",
        files: [{ name: "Home.PNG", mimeType: "image/png", size: 1000 }],
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(existing.status, 409);
  const existingData = await existing.json();
  assert.equal(existingData.error, "file_exists");
  assert.deepEqual(existingData.names, ["Home.PNG"]);

  // Duplicate inside one batch.
  const batch = await handleRequest(
    adminReq(
      "/api/admin/uploads/init",
      {
        groupName: "App Icons",
        category: "Icon",
        files: [
          { name: "camera.jpg", mimeType: "image/jpeg", size: 1000 },
          { name: "CAMERA.jpg", mimeType: "image/jpeg", size: 1000 },
        ],
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(batch.status, 409);
  const batchData = await batch.json();
  assert.equal(batchData.error, "file_exists");
  assert.deepEqual(batchData.names, ["camera.jpg"]);
  assert.equal(drive.sessions.length, 0);
});

test("icon rules do not loosen wallpaper groups", async () => {
  _clearCaches();
  const drive = mockDrive({ rootFolderId123: [] });
  const deps = { fetch: drive.fetchImpl, ...DEPS };
  const badBodies = [
    // SVG in a wallpaper slot.
    {
      ...VALID_BODY,
      files: VALID_BODY.files.map((f) =>
        f.slot === "desktop-1"
          ? { ...f, name: "a.svg", mimeType: "image/svg+xml" }
          : f,
      ),
    },
    // Slotless files outside the Icon category.
    { groupName: "Loose", category: "Nature", files: ICON_FILES.slice(0, 2) },
    // Wallpaper slots inside the Icon category.
    { groupName: "App Icons", category: "Icon", files: VALID_BODY.files },
    // More than one batch of icons per request.
    {
      groupName: "App Icons",
      category: "Icon",
      files: Array.from({ length: 101 }, (_, i) => ({
        name: `icon-${i}.png`,
        mimeType: "image/png",
        size: 100,
      })),
    },
  ];
  for (const body of badBodies) {
    const res = await handleRequest(
      adminReq("/api/admin/uploads/init", body, ENV.ADMIN_PASSWORD),
      ENV,
      deps,
    );
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 120));
  }
  assert.equal(drive.sessions.length, 0);
  assert.equal(drive.created.length, 0);
});

test("part delete trashes one icon by file name", async () => {
  _clearCaches();
  const drive = seededIconDrive();
  const res = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      {
        groupName: "App Icons",
        category: "icon",
        fileName: "settings.svg",
        confirmName: "App Icons",
      },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    { fetch: drive.fetchImpl, ...DEPS },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    trashed: true,
    group: { name: "App Icons", category: "Icon" },
    part: { name: "settings.svg" },
  });
  assert.deepEqual(drive.trashed, [
    { id: "iconSettings001", body: { trashed: true } },
  ]);
  assert.deepEqual(
    drive.children.get("groupIcons00001").map((f) => f.id),
    ["iconHome0000001"],
  );
});

test("icon part delete fails closed on missing, ambiguous, or slot targets", async () => {
  _clearCaches();
  const drive = mockDrive({
    rootFolderId123: [driveFile("categoryIcon001", "Icon", FOLDER)],
    categoryIcon001: [driveFile("groupIcons00001", "App Icons", FOLDER)],
    groupIcons00001: [
      driveFile("iconHome0000001", "home.png", "image/png"),
      driveFile("iconHome0000002", "home.png", "image/png"),
    ],
  });
  const deps = { fetch: drive.fetchImpl, ...DEPS };
  const base = {
    groupName: "App Icons",
    category: "Icon",
    confirmName: "App Icons",
  };

  const missing = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      { ...base, fileName: "nope.png" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "part_not_found" });

  const ambiguous = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      { ...base, fileName: "home.png" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(ambiguous.status, 409);
  assert.equal((await ambiguous.json()).error, "ambiguous_part");

  const slot = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      { ...base, slot: "desktop-1" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(slot.status, 400);

  const both = await handleRequest(
    adminReq(
      "/api/admin/parts/delete",
      { ...base, slot: "desktop-1", fileName: "home.png" },
      ENV.ADMIN_PASSWORD,
    ),
    ENV,
    deps,
  );
  assert.equal(both.status, 400);
  assert.equal(drive.trashed.length, 0);
});
