// WallStash Worker: serves the static gallery and a small JSON API backed by
// one Google Drive folder tree. Drive credentials live only in Worker secrets.

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_SLOTS = ["desktop-1", "desktop-2", "desktop-3", "mobile"];
const REQUIRED_SLOTS = ["desktop-1", "desktop-2", "mobile"];
const WALLPAPER_MIME_EXTENSIONS = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
  "image/avif": ["avif"],
};
// Icon collections accept mixed formats, including SVG. Wallpaper groups
// keep the narrower set above.
const ICON_MIME_EXTENSIONS = {
  ...WALLPAPER_MIME_EXTENSIONS,
  "image/svg+xml": ["svg"],
};
const ICON_CATEGORY = "Icon";
// 25 sessions per request stays well under the Workers subrequest limit;
// the CLI repeats batches automatically, so collections are unbounded.
const MAX_ICON_BATCH = 25;
const SLOT_PROPERTY = "wallstashSlot";
const KIND_PROPERTY = "wallstashKind";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const INDEX_TTL_MS = 5 * 60 * 1000;
const MAX_DEPTH = 3;
const FILE_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;
const SECRET_NAMES = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REFRESH_TOKEN",
  "ROOT_FOLDER_ID",
];

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; " +
    "script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

let tokenCache = null; // { key, token, expiresAt }
let indexCache = null; // { rootId, at, data }

export function _clearCaches() {
  tokenCache = null;
  indexCache = null;
}

export function isConfigured(env) {
  return SECRET_NAMES.every(
    (name) => typeof env?.[name] === "string" && env[name].trim().length > 0,
  );
}

function isIconCategory(category) {
  return (
    typeof category === "string" &&
    category.trim().toLowerCase() === ICON_CATEGORY.toLowerCase()
  );
}

function canonicalCategory(category) {
  if (!category) return "General";
  return isIconCategory(category) ? ICON_CATEGORY : category;
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function getAccessToken(env, fetchImpl) {
  const key = `${env.GOOGLE_CLIENT_ID}:${env.GOOGLE_REFRESH_TOKEN.length}`;
  if (tokenCache && tokenCache.key === key && tokenCache.expiresAt > Date.now()) {
    return tokenCache.token;
  }
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error("token request failed");
  const data = await res.json();
  if (!data.access_token) throw new Error("token response missing access token");
  const ttlMs = Math.max(60, (Number(data.expires_in) || 3600) - 60) * 1000;
  tokenCache = { key, token: data.access_token, expiresAt: Date.now() + ttlMs };
  return data.access_token;
}

async function listChildren(folderId, token, fetchImpl) {
  const files = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      pageSize: "1000",
      fields:
        "nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,parents,thumbnailLink,imageMediaMetadata,appProperties)",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      orderBy: "name",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await fetchImpl(`${DRIVE_API}/files?${params}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error("drive list failed");
    const data = await res.json();
    files.push(...(data.files || []));
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return files;
}

function baseName(name) {
  return String(name || "").replace(/\.[^.]+$/, "").toLowerCase();
}

export function classifyParts(images) {
  const sorted = [...images].sort((a, b) =>
    String(a.name).localeCompare(String(b.name)),
  );
  const parts = [];
  const usedDesktop = new Set();
  const pending = [];

  for (const file of sorted) {
    // Files uploaded through the admin API carry their slot in Drive
    // appProperties, so their display name can stay free-form
    // (e.g. "Sol - Saturn Left.jpg"). An unknown value is ignored and the
    // legacy name/orientation fallbacks below take over.
    const slot = file.appProperties?.[SLOT_PROPERTY];
    if (UPLOAD_SLOTS.includes(slot)) {
      if (slot === "mobile") {
        parts.push({ file, kind: "mobile", index: 1 });
      } else {
        const index = Number(slot.slice("desktop-".length));
        usedDesktop.add(index);
        parts.push({ file, kind: "desktop", index });
      }
      continue;
    }
    const base = baseName(file.name);
    if (/(^|[-_\s])(mobile|phone)([-_\s]|$)/.test(base) || base.includes("mobile")) {
      parts.push({ file, kind: "mobile", index: 1 });
      continue;
    }
    const match = base.match(/(?:desktop|part)[-_\s]?([1-9])/);
    if (match) {
      const index = Number(match[1]);
      usedDesktop.add(index);
      parts.push({ file, kind: "desktop", index });
      continue;
    }
    pending.push(file);
  }

  let nextDesktop = 1;
  const takeDesktopIndex = () => {
    while (usedDesktop.has(nextDesktop)) nextDesktop += 1;
    usedDesktop.add(nextDesktop);
    return nextDesktop;
  };

  for (const file of pending) {
    const width = Number(file.imageMediaMetadata?.width) || 0;
    const height = Number(file.imageMediaMetadata?.height) || 0;
    if (width > 0 && height > width) {
      parts.push({ file, kind: "mobile", index: 1 });
    } else {
      parts.push({ file, kind: "desktop", index: takeDesktopIndex() });
    }
  }

  parts.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "desktop" ? -1 : 1;
    if (a.index !== b.index) return a.index - b.index;
    return String(a.file.name).localeCompare(String(b.file.name));
  });

  let mobileCount = 0;
  return parts.map(({ file, kind, index }) => {
    let label;
    if (kind === "mobile") {
      mobileCount += 1;
      label = mobileCount === 1 ? "Mobile" : `Mobile ${mobileCount}`;
    } else {
      label = `Desktop Part ${index}`;
    }
    return {
      id: file.id,
      label,
      kind,
      index,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size != null ? Number(file.size) : null,
      width: Number(file.imageMediaMetadata?.width) || null,
      height: Number(file.imageMediaMetadata?.height) || null,
    };
  });
}

export function classifyIconParts(images) {
  return [...images]
    .sort((a, b) =>
      String(a.name).localeCompare(String(b.name), undefined, {
        numeric: true,
        sensitivity: "base",
      }),
    )
    .map((file, i) => ({
      id: file.id,
      label: String(file.name || "").replace(/\.[^.]+$/, ""),
      kind: "icon",
      index: i + 1,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size != null ? Number(file.size) : null,
      width: Number(file.imageMediaMetadata?.width) || null,
      height: Number(file.imageMediaMetadata?.height) || null,
    }));
}

export async function scanDrive(env, fetchImpl) {
  const token = await getAccessToken(env, fetchImpl);
  const groups = [];
  const fileIndex = new Map();

  const queue = [
    {
      id: env.ROOT_FOLDER_ID,
      name: "",
      depth: 0,
      category: null,
      createdTime: null,
      modifiedTime: null,
    },
  ];

  while (queue.length > 0) {
    const folder = queue.shift();
    const children = await listChildren(folder.id, token, fetchImpl);
    const images = children.filter(
      (f) => typeof f.mimeType === "string" && f.mimeType.startsWith("image/"),
    );
    const subfolders = children.filter((f) => f.mimeType === FOLDER_MIME);

    if (folder.depth >= 1 && images.length > 0) {
      const category = canonicalCategory(folder.category);
      const type = isIconCategory(category) ? "icon" : "wallpaper";
      const parts =
        type === "icon" ? classifyIconParts(images) : classifyParts(images);
      for (const part of parts) {
        const source = images.find((f) => f.id === part.id);
        fileIndex.set(part.id, {
          name: part.name,
          mimeType: part.mimeType,
          kind: part.kind,
          thumbnailLink: source?.thumbnailLink || null,
        });
      }
      groups.push({
        id: folder.id,
        name: folder.name,
        category,
        type,
        createdTime: folder.createdTime || null,
        modifiedTime: folder.modifiedTime || null,
        parts,
      });
    }

    if (folder.depth < MAX_DEPTH) {
      for (const sub of subfolders) {
        queue.push({
          id: sub.id,
          name: sub.name,
          depth: folder.depth + 1,
          // root/<category>/<group>: the depth-1 folder names the category.
          category:
            folder.depth === 0 ? null : folder.category || folder.name,
          createdTime: sub.createdTime || null,
          modifiedTime: sub.modifiedTime || null,
        });
      }
    }
  }

  groups.sort((a, b) => a.name.localeCompare(b.name));
  return { groups, fileIndex };
}

async function getIndex(env, fetchImpl) {
  if (
    indexCache &&
    indexCache.rootId === env.ROOT_FOLDER_ID &&
    Date.now() - indexCache.at < INDEX_TTL_MS
  ) {
    return indexCache.data;
  }
  const data = await scanDrive(env, fetchImpl);
  indexCache = { rootId: env.ROOT_FOLDER_ID, at: Date.now(), data };
  return data;
}

function thumbUrl(thumbnailLink) {
  if (/=[swh]\d+/.test(thumbnailLink)) {
    return thumbnailLink.replace(/=[swh]\d+[^/]*$/, "=s800");
  }
  return `${thumbnailLink}=s800`;
}

async function serveThumb(fileId, env, fetchImpl, headOnly) {
  const { fileIndex } = await getIndex(env, fetchImpl);
  const entry = fileIndex.get(fileId);
  if (!entry) return json({ error: "not_found" }, 404);

  const token = await getAccessToken(env, fetchImpl);
  const url = entry.thumbnailLink
    ? thumbUrl(entry.thumbnailLink)
    : `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const upstream = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!upstream.ok) return json({ error: "drive_unavailable" }, 502);

  const upstreamType = upstream.headers.get("content-type") || "";
  const servingSvg =
    entry.mimeType === "image/svg+xml" &&
    (!entry.thumbnailLink || upstreamType.includes("image/svg+xml"));
  const headers = {
    "content-type": servingSvg
      ? "image/svg+xml"
      : upstreamType || entry.mimeType || "image/jpeg",
    "cache-control": "public, max-age=86400, stale-while-revalidate=604800",
    ...SECURITY_HEADERS,
  };
  if (servingSvg) {
    // An SVG opened directly must never run script in this origin.
    headers["content-security-policy"] = "default-src 'none'; sandbox";
    headers["content-disposition"] =
      `inline; filename="${String(entry.name || "icon.svg").replace(/["\\]/g, "_")}"`;
  }
  const length = upstream.headers.get("content-length");
  if (length) headers["content-length"] = length;
  if (headOnly) {
    try { await upstream.body?.cancel(); } catch { /* ignore */ }
    return new Response(null, { status: 200, headers });
  }
  return new Response(upstream.body, { status: 200, headers });
}

async function serveDownload(fileId, env, fetchImpl, headOnly) {
  const { fileIndex } = await getIndex(env, fetchImpl);
  const entry = fileIndex.get(fileId);
  if (!entry) return json({ error: "not_found" }, 404);

  const token = await getAccessToken(env, fetchImpl);
  const upstream = await fetchImpl(
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!upstream.ok) return json({ error: "drive_unavailable" }, 502);

  const filename = entry.name || "wallpaper";
  const headers = {
    "content-type": entry.mimeType || "application/octet-stream",
    "content-disposition":
      `attachment; filename="${filename.replace(/["\\]/g, "_")}"; ` +
      `filename*=UTF-8''${encodeURIComponent(filename)}`,
    "cache-control": "public, max-age=3600",
    ...SECURITY_HEADERS,
  };
  const length = upstream.headers.get("content-length");
  if (length) headers["content-length"] = length;
  if (headOnly) {
    try { await upstream.body?.cancel(); } catch { /* ignore */ }
    return new Response(null, { status: 200, headers });
  }
  return new Response(upstream.body, { status: 200, headers });
}

// --- Admin upload/delete API ------------------------------------------------
// There is deliberately no upload UI. Uploads go through this password-locked
// API (see scripts/upload.mjs): the Worker only creates folders and Drive
// resumable-upload sessions; file bytes travel from the client straight to
// Google, never through the Worker.

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Returns null when authorized, or an error Response.
async function checkAdmin(request, env, deps) {
  const expected = env?.ADMIN_PASSWORD;
  if (typeof expected !== "string" || expected.length === 0) {
    return json({ error: "not_configured" }, 503);
  }
  const provided = request.headers.get("x-admin-password") || "";
  const [providedHash, expectedHash] = await Promise.all([
    sha256Hex(provided),
    sha256Hex(expected),
  ]);
  if (!provided || !timingSafeEqual(providedHash, expectedHash)) {
    const delayMs = deps.authDelayMs ?? 250;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return json({ error: "unauthorized" }, 401);
  }
  return null;
}

function cleanName(value, maxLength) {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  if (!name || name.length > maxLength) return null;
  if (name === "." || name === ".." || name.startsWith(".")) return null;
  // Path separators, Drive/query metacharacters and control chars are refused.
  if (/[/\\:*?"<>|\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

// The original file name is preserved in Drive and on download, so it is
// validated strictly: basename only (no path separators), no control or
// filesystem-hostile characters, bounded length, and an extension that
// matches the declared MIME type.
function cleanFileName(value, mimeType, mimeExtensions = WALLPAPER_MIME_EXTENSIONS) {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  if (!name || name.length > 120) return null;
  if (name.startsWith(".")) return null;
  if (/[/\\:*?"<>|\u0000-\u001f\u007f]/.test(name)) return null;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  if (!mimeExtensions[mimeType]?.includes(extension)) return null;
  return name;
}

function validateUploadInit(body) {
  if (!body || typeof body !== "object") return { error: "invalid body" };
  const groupName = cleanName(body.groupName, 80);
  if (!groupName) return { error: "invalid groupName" };
  let category = null;
  if (body.category != null && String(body.category).trim() !== "") {
    category = cleanName(body.category, 50);
    if (!category) return { error: "invalid category" };
    category = canonicalCategory(category);
  }
  const isIcon = isIconCategory(category);
  const maxFiles = isIcon ? MAX_ICON_BATCH : 4;
  if (
    !Array.isArray(body.files) ||
    body.files.length < 1 ||
    body.files.length > maxFiles
  ) {
    return {
      error: isIcon
        ? `files must contain 1 to ${MAX_ICON_BATCH} entries per batch`
        : "files must contain 1 to 4 entries",
    };
  }
  const mimeExtensions = isIcon
    ? ICON_MIME_EXTENSIONS
    : WALLPAPER_MIME_EXTENSIONS;
  const seenSlots = new Set();
  const seenNames = new Map();
  const duplicateNames = [];
  const files = [];
  for (const entry of body.files) {
    if (!entry || typeof entry !== "object") return { error: "invalid file entry" };
    const { slot, name, mimeType, size } = entry;
    if (isIcon) {
      if (slot != null && slot !== "icon") {
        return { error: `icon files do not use slot: ${slot}` };
      }
    } else {
      if (!UPLOAD_SLOTS.includes(slot) || seenSlots.has(slot)) {
        return { error: `invalid or duplicate slot: ${slot}` };
      }
      seenSlots.add(slot);
    }
    const label = isIcon ? "icon" : slot;
    if (!mimeExtensions[mimeType]) {
      return { error: `unsupported type for ${label}` };
    }
    const fileName = cleanFileName(name, mimeType, mimeExtensions);
    if (!fileName) return { error: `invalid file name for ${label}` };
    const nameKey = fileName.toLowerCase();
    if (seenNames.has(nameKey)) {
      if (isIcon) {
        if (!duplicateNames.includes(seenNames.get(nameKey))) {
          duplicateNames.push(seenNames.get(nameKey));
        }
      } else {
        return { error: `duplicate file name: ${fileName}` };
      }
    } else {
      seenNames.set(nameKey, fileName);
    }
    if (!Number.isInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
      return { error: `invalid size for ${label}` };
    }
    files.push({
      slot: isIcon ? "icon" : slot,
      name: fileName,
      mimeType,
      size,
    });
  }
  if (duplicateNames.length > 0) {
    return {
      error: "duplicate file names in this batch",
      code: "file_exists",
      status: 409,
      names: duplicateNames,
    };
  }
  return { groupName, category, files, isIcon };
}

function escapeQueryValue(value) {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function findFolder(parentId, name, token, fetchImpl) {
  const params = new URLSearchParams({
    q:
      `'${parentId}' in parents and name = '${escapeQueryValue(name)}' ` +
      `and mimeType = '${FOLDER_MIME}' and trashed = false`,
    pageSize: "10",
    fields: "files(id,name)",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  const res = await fetchImpl(`${DRIVE_API}/files?${params}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error("drive folder lookup failed");
  const data = await res.json();
  return data.files?.[0] || null;
}

async function createFolder(parentId, name, token, fetchImpl, appProperties) {
  const res = await fetchImpl(`${DRIVE_API}/files?supportsAllDrives=true`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name,
      mimeType: FOLDER_MIME,
      parents: [parentId],
      ...(appProperties ? { appProperties } : {}),
    }),
  });
  if (!res.ok) throw new Error("drive folder create failed");
  const data = await res.json();
  if (!data.id) throw new Error("drive folder create missing id");
  return data;
}

// The Icon category folder may have been created by hand with any casing
// ("icon", "ICON"); reuse it instead of creating a second category folder.
async function findIconCategoryFolder(parentId, token, fetchImpl) {
  const children = await listChildren(parentId, token, fetchImpl);
  return (
    children.find(
      (f) => f.mimeType === FOLDER_MIME && isIconCategory(f.name),
    ) || null
  );
}

async function ensureFolder(parentId, name, token, fetchImpl) {
  return (
    (await findFolder(parentId, name, token, fetchImpl)) ||
    createFolder(parentId, name, token, fetchImpl)
  );
}

async function createUploadSession(file, groupFolderId, origin, token, fetchImpl) {
  const name = file.name;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json; charset=UTF-8",
    "x-upload-content-type": file.mimeType,
    "x-upload-content-length": String(file.size),
  };
  if (origin) headers.origin = origin;
  const res = await fetchImpl(
    `${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true`,
    {
      method: "POST",
      headers,
      // The slot/kind travels in appProperties so classification never
      // depends on the (free-form) file name.
      body: JSON.stringify({
        name,
        parents: [groupFolderId],
        appProperties:
          file.slot === "icon"
            ? { [KIND_PROPERTY]: "icon" }
            : { [SLOT_PROPERTY]: file.slot },
      }),
    },
  );
  const sessionUrl = res.headers.get("location");
  if (!res.ok || !sessionUrl) throw new Error("drive upload session failed");
  return { slot: file.slot, name, sessionUrl };
}

async function handleUploadInit(request, env, fetchImpl) {
  const length = Number(request.headers.get("content-length")) || 0;
  if (length > 64 * 1024) return json({ error: "invalid_request" }, 413);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_request", message: "invalid JSON" }, 400);
  }
  const validated = validateUploadInit(body);
  if (validated.error) {
    return json(
      {
        error: validated.code || "invalid_request",
        message: validated.error,
        ...(validated.names ? { names: validated.names } : {}),
      },
      validated.status || 400,
    );
  }
  const { groupName, category, files, isIcon } = validated;

  const token = await getAccessToken(env, fetchImpl);
  let parentId = env.ROOT_FOLDER_ID;
  let categoryFolder = null;
  if (category) {
    categoryFolder = isIcon
      ? await findIconCategoryFolder(parentId, token, fetchImpl)
      : await findFolder(parentId, category, token, fetchImpl);
    if (categoryFolder) parentId = categoryFolder.id;
  }
  // Look the group up before creating anything: a brand-new group must
  // arrive complete (desktop-1 + desktop-2 + mobile), while an existing
  // group may receive any subset of its still-empty slots, e.g. a
  // replacement part after deleting the old one.
  let group = category && !categoryFolder
    ? null
    : await findFolder(parentId, groupName, token, fetchImpl);
  if (!group) {
    const provided = new Set(files.map((f) => f.slot));
    const missing = isIcon
      ? []
      : REQUIRED_SLOTS.filter((slot) => !provided.has(slot));
    if (missing.length > 0) {
      return json(
        {
          error: "missing_required_slots",
          slots: missing,
          message:
            "a new group requires desktop-1, desktop-2 and mobile; " +
            `missing: ${missing.join(", ")}`,
        },
        400,
      );
    }
    if (category && !categoryFolder) {
      parentId = (await createFolder(parentId, category, token, fetchImpl)).id;
    }
    group = await createFolder(
      parentId,
      groupName,
      token,
      fetchImpl,
      isIcon ? { [KIND_PROPERTY]: "icon" } : undefined,
    );
  }

  // Refuse to overwrite a slot that is already filled in this group.
  const children = await listChildren(group.id, token, fetchImpl);
  const images = children.filter(
    (f) => typeof f.mimeType === "string" && f.mimeType.startsWith("image/"),
  );
  if (isIcon) {
    const existingNames = new Set(
      images.map((f) => String(f.name).toLowerCase()),
    );
    const nameConflicts = files
      .map((f) => f.name)
      .filter((name) => existingNames.has(name.toLowerCase()));
    if (nameConflicts.length > 0) {
      return json(
        {
          error: "file_exists",
          names: nameConflicts,
          message: `already in this group: ${nameConflicts.join(", ")}`,
        },
        409,
      );
    }
  } else {
    const occupied = new Set(
      classifyParts(images).map((p) =>
        p.kind === "mobile" ? "mobile" : `desktop-${p.index}`,
      ),
    );
    const conflicts = files
      .map((f) => f.slot)
      .filter((slot) => occupied.has(slot));
    if (conflicts.length > 0) {
      return json({ error: "slot_exists", slots: conflicts }, 409);
    }
  }

  const origin = request.headers.get("origin") || "";
  const uploads = [];
  for (const file of files) {
    uploads.push(await createUploadSession(file, group.id, origin, token, fetchImpl));
  }
  return json({
    group: {
      name: groupName,
      category: category || "General",
      type: isIcon ? "icon" : "wallpaper",
      folderId: group.id,
    },
    uploads,
  });
}

async function invalidateIndex(request) {
  indexCache = null;
  try {
    const cache = globalThis.caches?.default;
    if (cache) {
      await cache.delete(new Request(new URL("/api/wallpapers", request.url)));
    }
  } catch {
    // Cache API is best-effort; the in-memory index is already cleared.
  }
}

async function handleUploadComplete(request) {
  await invalidateIndex(request);
  return json({ ok: true });
}

// --- Admin delete API -------------------------------------------------------
// Same password lock as uploads, no delete UI. Deleting moves the group
// folder (or a single part file) to the Google Drive Trash, never a
// permanent delete, so mistakes can be undone from Drive.

function validateDelete(body, needsPart) {
  if (!body || typeof body !== "object") return { error: "invalid body" };
  const groupName = cleanName(body.groupName, 80);
  if (!groupName) return { error: "invalid groupName" };
  if (body.confirmName !== groupName) {
    return { error: "confirmName must exactly match groupName" };
  }
  let category = null;
  if (body.category != null && String(body.category).trim() !== "") {
    category = cleanName(body.category, 50);
    if (!category) return { error: "invalid category" };
    category = canonicalCategory(category);
  }
  let slot = null;
  let fileName = null;
  if (needsPart) {
    const hasSlot = body.slot != null && String(body.slot).trim() !== "";
    const hasFileName =
      body.fileName != null && String(body.fileName).trim() !== "";
    if (hasSlot === hasFileName) {
      return { error: "provide exactly one of slot or fileName" };
    }
    if (hasSlot) {
      if (!UPLOAD_SLOTS.includes(body.slot)) {
        return { error: `invalid slot: ${body.slot}` };
      }
      slot = body.slot;
    } else {
      if (typeof body.fileName !== "string") {
        return { error: "invalid fileName" };
      }
      fileName = body.fileName.trim();
      if (
        !fileName ||
        fileName.length > 120 ||
        fileName.startsWith(".") ||
        /[/\\\u0000-\u001f\u007f]/.test(fileName)
      ) {
        return { error: "invalid fileName" };
      }
    }
  }
  return { groupName, category, slot, fileName };
}

function isImage(file) {
  return typeof file.mimeType === "string" && file.mimeType.startsWith("image/");
}

// Fresh (uncached) scan for delete targets. Supports root/<group>
// (category "General") and root/<category>/<group>. Group names match
// exactly; a given category must match exactly too, otherwise every
// category is searched and duplicates surface as ambiguity.
async function locateGroups(env, fetchImpl, groupName, category) {
  const token = await getAccessToken(env, fetchImpl);
  const candidates = [];
  const rootChildren = await listChildren(env.ROOT_FOLDER_ID, token, fetchImpl);
  const topFolders = rootChildren.filter((f) => f.mimeType === FOLDER_MIME);
  for (const folder of topFolders) {
    const children = await listChildren(folder.id, token, fetchImpl);
    const images = children.filter(isImage);
    const subfolders = children.filter((f) => f.mimeType === FOLDER_MIME);
    if (
      folder.name === groupName &&
      (!category || category === "General") &&
      (images.length > 0 || subfolders.length === 0)
    ) {
      candidates.push({
        id: folder.id,
        name: folder.name,
        category: "General",
        images,
      });
    }
    for (const sub of subfolders) {
      if (sub.name !== groupName) continue;
      const folderCategory = canonicalCategory(folder.name);
      if (category && category !== folderCategory) continue;
      const subChildren = await listChildren(sub.id, token, fetchImpl);
      candidates.push({
        id: sub.id,
        name: sub.name,
        category: folderCategory,
        images: subChildren.filter(isImage),
      });
    }
  }
  return { token, candidates };
}

async function trashDriveFile(fileId, token, fetchImpl) {
  const res = await fetchImpl(
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
    },
  );
  if (!res.ok) throw new Error("drive trash failed");
}

async function handleDelete(request, env, fetchImpl, needsPart) {
  const length = Number(request.headers.get("content-length")) || 0;
  if (length > 64 * 1024) return json({ error: "invalid_request" }, 413);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_request", message: "invalid JSON" }, 400);
  }
  const validated = validateDelete(body, needsPart);
  if (validated.error) {
    return json({ error: "invalid_request", message: validated.error }, 400);
  }
  const { groupName, category, slot, fileName } = validated;

  const { token, candidates } = await locateGroups(
    env,
    fetchImpl,
    groupName,
    category,
  );
  if (candidates.length === 0) return json({ error: "group_not_found" }, 404);
  if (candidates.length > 1) {
    return json(
      {
        error: "ambiguous_group",
        message: "more than one group matches; specify --category",
        categories: candidates.map((c) => c.category),
      },
      409,
    );
  }
  const group = candidates[0];

  if (!needsPart) {
    await trashDriveFile(group.id, token, fetchImpl);
    await invalidateIndex(request);
    return json({
      ok: true,
      trashed: true,
      group: { name: group.name, category: group.category },
    });
  }

  let matches;
  if (fileName) {
    matches = group.images
      .filter((f) => f.name === fileName)
      .map((f) => ({ id: f.id, name: f.name }));
  } else {
    if (isIconCategory(group.category)) {
      return json(
        {
          error: "invalid_request",
          message: "icon parts are deleted by fileName, not slot",
        },
        400,
      );
    }
    matches = classifyParts(group.images).filter(
      (p) => (p.kind === "mobile" ? "mobile" : `desktop-${p.index}`) === slot,
    );
  }
  if (matches.length === 0) return json({ error: "part_not_found" }, 404);
  if (matches.length > 1) {
    return json(
      {
        error: "ambiguous_part",
        message: fileName
          ? "more than one file has this name; delete by hand in Drive"
          : "more than one file fills this slot; delete by hand in Drive",
      },
      409,
    );
  }
  const part = matches[0];
  await trashDriveFile(part.id, token, fetchImpl);
  await invalidateIndex(request);
  return json({
    ok: true,
    trashed: true,
    group: { name: group.name, category: group.category },
    part: slot ? { slot, name: part.name } : { name: part.name },
  });
}

export async function handleRequest(request, env, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const url = new URL(request.url);
  const { pathname } = url;

  if (!pathname.startsWith("/api/")) {
    if (env?.ASSETS) {
      return withSecurityHeaders(await env.ASSETS.fetch(request));
    }
    return json({ error: "not_found" }, 404);
  }

  if (pathname.startsWith("/api/admin/")) {
    if (
      pathname !== "/api/admin/uploads/init" &&
      pathname !== "/api/admin/uploads/complete" &&
      pathname !== "/api/admin/groups/delete" &&
      pathname !== "/api/admin/parts/delete"
    ) {
      return json({ error: "not_found" }, 404);
    }
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    }
    try {
      const authError = await checkAdmin(request, env, deps);
      if (authError) return authError;
      if (!isConfigured(env)) return json({ error: "not_configured" }, 503);
      if (pathname === "/api/admin/uploads/init") {
        return await handleUploadInit(request, env, fetchImpl);
      }
      if (pathname === "/api/admin/groups/delete") {
        return await handleDelete(request, env, fetchImpl, false);
      }
      if (pathname === "/api/admin/parts/delete") {
        return await handleDelete(request, env, fetchImpl, true);
      }
      return await handleUploadComplete(request);
    } catch {
      return json({ error: "drive_unavailable" }, 502);
    }
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
  }
  const headOnly = request.method === "HEAD";

  try {
    if (pathname === "/api/health") {
      const body = { ok: true, configured: isConfigured(env) };
      return headOnly
        ? new Response(null, {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS },
          })
        : json(body);
    }

    if (!isConfigured(env)) {
      return json({ error: "not_configured" }, 503);
    }

    if (pathname === "/api/wallpapers") {
      const { groups } = await getIndex(env, fetchImpl);
      if (headOnly) {
        return new Response(null, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            ...SECURITY_HEADERS,
          },
        });
      }
      return json({ groups }, 200, { "cache-control": "no-store" });
    }

    const thumbMatch = pathname.match(/^\/api\/thumb\/([^/]+)$/);
    if (thumbMatch) {
      const fileId = decodeURIComponent(thumbMatch[1]);
      if (!FILE_ID_RE.test(fileId)) return json({ error: "not_found" }, 404);
      return await serveThumb(fileId, env, fetchImpl, headOnly);
    }

    const downloadMatch = pathname.match(/^\/api\/download\/([^/]+)$/);
    if (downloadMatch) {
      const fileId = decodeURIComponent(downloadMatch[1]);
      if (!FILE_ID_RE.test(fileId)) return json({ error: "not_found" }, 404);
      return await serveDownload(fileId, env, fetchImpl, headOnly);
    }

    return json({ error: "not_found" }, 404);
  } catch {
    return json({ error: "drive_unavailable" }, 502);
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
