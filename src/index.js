// WallStash Worker: serves the static gallery and a small JSON API backed by
// one Google Drive folder tree. Drive credentials live only in Worker secrets.

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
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
        "nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,parents,thumbnailLink,imageMediaMetadata)",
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
      const parts = classifyParts(images);
      for (const part of parts) {
        const source = images.find((f) => f.id === part.id);
        fileIndex.set(part.id, {
          name: part.name,
          mimeType: part.mimeType,
          thumbnailLink: source?.thumbnailLink || null,
        });
      }
      groups.push({
        id: folder.id,
        name: folder.name,
        category: folder.category || "General",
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

  const headers = {
    "content-type":
      upstream.headers.get("content-type") || entry.mimeType || "image/jpeg",
    "cache-control": "public, max-age=86400, stale-while-revalidate=604800",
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
          headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS },
        });
      }
      return json(
        { groups },
        200,
        { "cache-control": "public, max-age=300" },
      );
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
