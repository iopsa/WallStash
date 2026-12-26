import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest, _clearCaches } from "../src/index.js";

const ENV = {
  GOOGLE_CLIENT_ID: "test-client-id",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  GOOGLE_REFRESH_TOKEN: "test-refresh-token",
  ROOT_FOLDER_ID: "rootFolderId123",
};

const FOLDER = "application/vnd.google-apps.folder";

function file(id, name, mimeType, extra = {}) {
  return {
    id,
    name,
    mimeType,
    size: "2048",
    createdTime: "2026-12-01T00:00:00.000Z",
    modifiedTime: "2026-12-02T00:00:00.000Z",
    thumbnailLink: `https://lh3.googleusercontent.com/${id}=s220`,
    imageMediaMetadata: { width: 1920, height: 1080 },
    ...extra,
  };
}

const TREE = {
  rootFolderId123: [
    file("categoryNature1", "Nature", FOLDER),
    file("groupLoose00001", "Loose Ends", FOLDER),
  ],
  categoryNature1: [file("groupMisty00001", "Misty Lake", FOLDER)],
  groupMisty00001: [
    file("imgDesktop10001", "desktop-1.jpg", "image/jpeg"),
    file("imgDesktop20001", "desktop-2.jpg", "image/jpeg"),
    file("imgDesktop30001", "part-3.jpg", "image/jpeg"),
    file("imgMobile000001", "mobile.jpg", "image/jpeg", {
      imageMediaMetadata: { width: 1080, height: 1920 },
    }),
    file("notesFile000001", "notes.txt", "text/plain"),
  ],
  groupLoose00001: [
    file("imgWide00000001", "sunset.jpg", "image/jpeg"),
    file("imgTall00000001", "portrait.jpg", "image/jpeg", {
      imageMediaMetadata: { width: 1080, height: 1920 },
    }),
  ],
};

function mockFetch(calls = [], tree = TREE) {
  return async (url, options = {}) => {
    const u = new URL(String(url));
    calls.push(u.toString());
    if (u.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "test-access-token", expires_in: 3600 });
    }
    if (u.pathname === "/drive/v3/files") {
      const q = u.searchParams.get("q") || "";
      const parent = q.match(/'([^']+)' in parents/)?.[1];
      return Response.json({ files: tree[parent] || [] });
    }
    const media = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (media && u.searchParams.get("alt") === "media") {
      return new Response("fake-image-bytes", {
        headers: { "content-type": "image/jpeg", "content-length": "16" },
      });
    }
    if (u.hostname === "lh3.googleusercontent.com") {
      return new Response("fake-thumb", {
        headers: { "content-type": "image/jpeg" },
      });
    }
    return new Response("unexpected", { status: 500 });
  };
}

function req(path, method = "GET") {
  return new Request(`https://wallstash.example${path}`, { method });
}

test("scan builds groups with categories and classified parts", async () => {
  _clearCaches();
  const res = await handleRequest(req("/api/wallpapers"), ENV, {
    fetch: mockFetch(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const { groups } = await res.json();
  assert.equal(groups.length, 2);

  const misty = groups.find((g) => g.name === "Misty Lake");
  assert.equal(misty.category, "Nature");
  assert.deepEqual(
    misty.parts.map((p) => p.label),
    ["Desktop Part 1", "Desktop Part 2", "Desktop Part 3", "Mobile"],
  );
  assert.deepEqual(
    misty.parts.map((p) => p.kind),
    ["desktop", "desktop", "desktop", "mobile"],
  );
  assert.equal(misty.parts[0].width, 1920);
  assert.equal(misty.parts[0].size, 2048);

  const loose = groups.find((g) => g.name === "Loose Ends");
  assert.equal(loose.category, "General");
  // Orientation fallback: landscape -> Desktop Part 1, portrait -> Mobile.
  assert.deepEqual(
    loose.parts.map((p) => p.label),
    ["Desktop Part 1", "Mobile"],
  );
});

test("scan classifies free-form names by appProperties slot", async () => {
  _clearCaches();
  const tree = {
    rootFolderId123: [file("categorySpace01", "Space", FOLDER)],
    categorySpace01: [file("groupSaturn0001", "Saturn Kronos", FOLDER)],
    groupSaturn0001: [
      // Deliberately shuffled; slots come from appProperties, not names.
      file("imgSaturnRight1", "Sol - Saturn Right.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-3" },
      }),
      file("imgSaturnMobile", "Sol - Saturn Mobile.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "mobile" },
        imageMediaMetadata: { width: 921, height: 2048 },
      }),
      file("imgSaturnLeft01", "Sol - Saturn Left.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-1" },
      }),
      file("imgSaturnCenter", "Sol - Saturn Center.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-2" },
      }),
    ],
  };
  const calls = [];
  const res = await handleRequest(req("/api/wallpapers"), ENV, {
    fetch: mockFetch(calls, tree),
  });
  assert.equal(res.status, 200);
  const { groups } = await res.json();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].category, "Space");
  assert.deepEqual(
    groups[0].parts.map((p) => [p.label, p.name]),
    [
      ["Desktop Part 1", "Sol - Saturn Left.jpg"],
      ["Desktop Part 2", "Sol - Saturn Center.jpg"],
      ["Desktop Part 3", "Sol - Saturn Right.jpg"],
      ["Mobile", "Sol - Saturn Mobile.jpg"],
    ],
  );
  // The scan must ask Drive for appProperties.
  assert.ok(calls.some((c) => decodeURIComponent(c).includes("appProperties")));

  // Download keeps the free-form name.
  const dl = await handleRequest(req("/api/download/imgSaturnLeft01"), ENV, {
    fetch: mockFetch([], tree),
  });
  assert.equal(dl.status, 200);
  assert.match(
    dl.headers.get("content-disposition"),
    /Sol - Saturn Left\.jpg/,
  );
});

test("scan ignores invalid appProperties slots and falls back", async () => {
  _clearCaches();
  const tree = {
    rootFolderId123: [file("groupOdd0000001", "Odd Ones", FOLDER)],
    groupOdd0000001: [
      file("imgOddWide00001", "whatever.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-9" },
      }),
      file("imgOddTall00001", "tall.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "bogus" },
        imageMediaMetadata: { width: 1080, height: 1920 },
      }),
      file("imgOddLegacy001", "desktop-2.jpg", "image/jpeg"),
    ],
  };
  const res = await handleRequest(req("/api/wallpapers"), ENV, {
    fetch: mockFetch([], tree),
  });
  assert.equal(res.status, 200);
  const { groups } = await res.json();
  assert.deepEqual(
    groups[0].parts.map((p) => [p.label, p.name]),
    [
      ["Desktop Part 1", "whatever.jpg"],
      ["Desktop Part 2", "desktop-2.jpg"],
      ["Mobile", "tall.jpg"],
    ],
  );
});

test("health reports configured state", async () => {
  _clearCaches();
  const res = await handleRequest(req("/api/health"), ENV, { fetch: mockFetch() });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, configured: true });

  const bare = await handleRequest(req("/api/health"), {}, { fetch: mockFetch() });
  assert.deepEqual(await bare.json(), { ok: true, configured: false });
});

test("missing secrets return 503 not_configured", async () => {
  _clearCaches();
  const res = await handleRequest(req("/api/wallpapers"), {}, {
    fetch: mockFetch(),
  });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "not_configured" });
});

test("download rejects ids outside the scanned index", async () => {
  _clearCaches();
  const calls = [];
  const res = await handleRequest(
    req("/api/download/notInIndex12345"),
    ENV,
    { fetch: mockFetch(calls) },
  );
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "not_found" });
  assert.ok(!calls.some((c) => c.includes("notInIndex12345")));
});

test("download streams an indexed file with its original name", async () => {
  _clearCaches();
  const res = await handleRequest(req("/api/download/imgDesktop10001"), ENV, {
    fetch: mockFetch(),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition"), /desktop-1\.jpg/);
  assert.equal(await res.text(), "fake-image-bytes");
});

test("thumb proxies the Drive thumbnail for indexed files only", async () => {
  _clearCaches();
  const ok = await handleRequest(req("/api/thumb/imgMobile000001"), ENV, {
    fetch: mockFetch(),
  });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "fake-thumb");

  _clearCaches();
  const denied = await handleRequest(req("/api/thumb/unknownId123456"), ENV, {
    fetch: mockFetch(),
  });
  assert.equal(denied.status, 404);
});

test("non-GET methods are rejected", async () => {
  _clearCaches();
  const res = await handleRequest(req("/api/wallpapers", "POST"), ENV, {
    fetch: mockFetch(),
  });
  assert.equal(res.status, 405);
});

test("scan returns icon collections with every file sorted by name", async () => {
  _clearCaches();
  const tree = {
    rootFolderId123: [
      file("categoryIcon001", "icon", FOLDER),
      file("categorySpace01", "Space", FOLDER),
    ],
    categoryIcon001: [file("groupIcons00001", "App Icons", FOLDER)],
    groupIcons00001: [
      file("iconSettings001", "settings.svg", "image/svg+xml", {
        thumbnailLink: null,
        imageMediaMetadata: undefined,
      }),
      file("iconHome0000001", "home.png", "image/png", {
        imageMediaMetadata: { width: 512, height: 512 },
      }),
      file("iconCamera00001", "camera.jpg", "image/jpeg"),
      file("iconMail0000001", "mail.webp", "image/webp"),
      file("iconNotes000001", "notes.txt", "text/plain"),
    ],
    categorySpace01: [file("groupSaturn0001", "Saturn Kronos", FOLDER)],
    groupSaturn0001: [
      file("imgSaturnLeft01", "Sol - Saturn Left.jpg", "image/jpeg", {
        appProperties: { wallstashSlot: "desktop-1" },
      }),
    ],
  };
  const res = await handleRequest(req("/api/wallpapers"), ENV, {
    fetch: mockFetch([], tree),
  });
  assert.equal(res.status, 200);
  const { groups } = await res.json();
  const icons = groups.find((g) => g.name === "App Icons");
  assert.equal(icons.category, "Icon");
  assert.equal(icons.type, "icon");
  assert.deepEqual(
    icons.parts.map((p) => [p.kind, p.label, p.name]),
    [
      ["icon", "camera", "camera.jpg"],
      ["icon", "home", "home.png"],
      ["icon", "mail", "mail.webp"],
      ["icon", "settings", "settings.svg"],
    ],
  );
  const wallpaper = groups.find((g) => g.name === "Saturn Kronos");
  assert.equal(wallpaper.type, "wallpaper");

  // SVG without a Drive thumbnail is served as the file itself, with a
  // sandbox CSP so opening it directly cannot run script in this origin.
  const thumb = await handleRequest(req("/api/thumb/iconSettings001"), ENV, {
    fetch: mockFetch([], tree),
  });
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get("content-type"), "image/svg+xml");
  assert.equal(
    thumb.headers.get("content-security-policy"),
    "default-src 'none'; sandbox",
  );
  assert.equal(thumb.headers.get("x-content-type-options"), "nosniff");

  // Download stays an attachment with the original name.
  const dl = await handleRequest(req("/api/download/iconSettings001"), ENV, {
    fetch: mockFetch([], tree),
  });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get("content-disposition"), /attachment/);
  assert.match(dl.headers.get("content-disposition"), /settings\.svg/);
});
