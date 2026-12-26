# WallStash

A calmer home for your wallpapers. Save wallpapers. Download anytime.

WallStash is a small responsive gallery. The code lives on GitHub, a
Cloudflare Worker serves the site and API, and the wallpaper files live in
Google Drive — no image files in the repo, no database, no server to run.

## Architecture

- **GitHub** — code only: static frontend (`public/`), Worker (`src/index.js`),
  `wrangler.toml`.
- **Cloudflare Worker** (`wallstash`) — serves the gallery, reads the Drive
  folder tree, proxies thumbnails and downloads with caching. The Drive index
  is cached for about 5 minutes to save API quota.
- **Google Drive** — image storage. One folder per wallpaper group. Adding a
  wallpaper means uploading a folder to Drive, or using the password-locked
  upload API below; the site picks it up on the next index refresh, no
  redeploy needed.

There is deliberately **no upload or delete UI** on the public site — no
button, no login form. Uploads and deletes go through small CLIs
(`scripts/upload.mjs`, `scripts/delete.mjs`) that talk
to an admin API locked by the `ADMIN_PASSWORD` secret. The Worker only
creates the folders and Drive resumable-upload sessions; file bytes travel
from the CLI straight to Google and never pass through the Worker, so Worker
request-size and memory limits do not apply to uploads.

Files in Drive stay private. The Worker holds the OAuth credentials as
secrets and only serves files that appear in the scanned folder tree.

## Drive layout

Point `ROOT_FOLDER_ID` at a root folder. Groups can sit directly under the
root, or one level deeper inside a category folder:

```
WallStash/                  <- ROOT_FOLDER_ID
  Space/                    <- category
    Saturn Kronos/          <- group
      Sol - Saturn Left.jpg
      Sol - Saturn Center.jpg
      Sol - Saturn Right.jpg
      Sol - Saturn Mobile.jpg
  Loose Ends/               <- group, category "General"
    desktop-1.jpg
    desktop-2.jpg
    mobile.jpg
  Icon/                     <- icon collections (category "Icon")
    App Icons/              <- one group, many icons
      home.png
      settings.svg
      camera.jpg
```

File names are free-form — `<Theme> - <Subject> <Position>.jpg` is the house
style — and are preserved in Drive and on download. Uploads through the CLI
record which slot each file fills (Desktop Part 1–3, Mobile) in the Drive
file's `appProperties` (`wallstashSlot`), so classification never depends on
the name.

Files uploaded to Drive by hand have no slot property, so they fall back to
their name, then to orientation:

| Name | Shown as |
| --- | --- |
| `desktop-1`, `desktop-2`, `desktop-3` (or `part-1` … `part-3`) | Desktop Part 1–3 |
| `mobile` (or `phone`) | Mobile |
| anything else | portrait → Mobile, landscape → next Desktop part |

Any image extension works (`.jpg`, `.png`, `.webp`, …). Non-image files are
ignored.

Groups under the **Icon** category (matched case-insensitively, shown as
"Icon") are icon collections instead of wallpaper groups: one group holds
as many icons as you like, in mixed formats (JPEG, PNG, WebP, AVIF and
SVG), with no Desktop/Mobile slots. The gallery shows an "N Icons" badge,
and the group detail is a searchable grid with a download per icon.
Creating the `Icon/<group>` folders by hand in Drive works too.

## Secrets

Set these five Worker secrets. Never commit their values.

| Secret | What it is |
| --- | --- |
| `GOOGLE_CLIENT_ID` | OAuth client ID for the Drive account |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | Refresh token with Drive **write** access (see below) |
| `ROOT_FOLDER_ID` | ID of the root Drive folder shown above |
| `ADMIN_PASSWORD` | Password for the upload API (choose your own) |

Until the four Google secrets are set, `/api/wallpapers` returns
`503 {"error":"not_configured"}` and the site shows a short notice. Until
`ADMIN_PASSWORD` is set, the admin API returns the same `503`.

The refresh token now needs write access so the Worker can create folders
and upload sessions. Use the scope
`https://www.googleapis.com/auth/drive`. The narrower `drive.file` scope
only works if the app itself created the root folder; for an existing root
folder, use the full `drive` scope. If your current token was issued with a
read-only scope, re-issue it with the write scope and update the secret.

## Deploy (Workers Builds)

1. In the Cloudflare dashboard, open **Workers & Pages → Create → Import a
   repository** and connect the GitHub repo `iopsa/WallStash`.
2. Worker name: `wallstash`. Build command: leave empty.
   Deploy command: `npx wrangler deploy`.
3. After the first deploy, open the Worker → **Settings → Variables and
   Secrets** and add the five secrets from the table above.
4. Optionally attach a custom domain under **Settings → Domains & Routes**.

Pushing to `main` redeploys automatically.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars   # fill in the five values locally
npm run dev
npm test
```

`.dev.vars` is git-ignored. Without it the site still loads and the API
reports `not_configured`.

## Uploading

Uploads are CLI-only. The password comes from the environment, never from a
command-line argument:

```sh
WALLSTASH_ADMIN_PASSWORD='your-admin-password' node scripts/upload.mjs \
  --url https://wallstash.example.workers.dev \
  --group "Saturn Kronos" --category Space \
  --desktop-1 "Sol - Saturn Left.jpg" \
  --desktop-2 "Sol - Saturn Center.jpg" \
  --desktop-3 "Sol - Saturn Right.jpg" \
  --mobile "Sol - Saturn Mobile.jpg"
```

- `--category` and `--desktop-3` are optional. A **new** group requires
  Desktop Part 1, Desktop Part 2 and Mobile (2–3 desktop parts + 1 mobile
  per group). For a group that **already exists**, any subset of its empty
  slots may be uploaded — for example a single replacement part after
  deleting the old one (see below).
- JPEG, PNG, WebP and AVIF up to 50 MB per file. The local file's name is
  kept as-is in Drive and on download (basename only; the extension must
  match the image type).
- The CLI asks the Worker to create the category/group folders and a Drive
  resumable-upload session per file, then uploads each file directly to
  Google in 8 MiB chunks with progress and limited retries, and finally
  tells the Worker to refresh its index.
- If a slot (`desktop-1`, …) is already filled in that group, the API
  refuses with `409 slot_exists` instead of overwriting. Uploading straight
  to Drive by hand still works too.

### Icon collections

Upload a whole folder of icons (supported images directly inside it, not
recursive, sorted by name) or repeat `--file`. Formats may be mixed,
including SVG, up to 50 MB per file. The CLI sends batches of 25 files
per API request and repeats automatically, so a collection can grow
without a practical limit; adding more icons to an existing Icon group
works the same way. File names are kept as-is, and a name that already
exists in the group is refused with `409 file_exists` (nothing is
overwritten).

```sh
WALLSTASH_ADMIN_PASSWORD=... node scripts/upload.mjs \
  --url https://wallstash.example.workers.dev \
  --group "App Icons" --category Icon --dir ./folder-icon

WALLSTASH_ADMIN_PASSWORD=... node scripts/upload.mjs \
  --url https://wallstash.example.workers.dev \
  --group "App Icons" --category Icon \
  --file home.png --file settings.svg
```

## Deleting

Deletes are CLI-only too, locked by the same admin password from the
environment. `--confirm` must repeat the group name exactly or the CLI
refuses to run. Deleting moves the target to the **Google Drive Trash** —
nothing is permanently deleted, and it can be restored from Drive.

Delete a whole group (omit `--category` to search every category; if the
name exists in more than one, the API answers `409 ambiguous_group` and
deletes nothing):

```sh
WALLSTASH_ADMIN_PASSWORD=... node scripts/delete.mjs \
  --url https://wallstash.example.workers.dev \
  --group "Saturn Kronos" --category Space \
  --confirm "Saturn Kronos"
```

Delete a single part, then upload a replacement into the freed slot:

```sh
WALLSTASH_ADMIN_PASSWORD=... node scripts/delete.mjs \
  --url https://wallstash.example.workers.dev \
  --group "Saturn Kronos" --category Space \
  --slot desktop-1 --confirm "Saturn Kronos"

WALLSTASH_ADMIN_PASSWORD=... node scripts/upload.mjs \
  --url https://wallstash.example.workers.dev \
  --group "Saturn Kronos" --category Space \
  --desktop-1 "Sol - Saturn Left.jpg"
```

Delete a single icon from an Icon collection by its file name:

```sh
WALLSTASH_ADMIN_PASSWORD=... node scripts/delete.mjs \
  --url https://wallstash.example.workers.dev \
  --group "App Icons" --category Icon \
  --file "settings.svg" --confirm "App Icons"
```

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | `{ ok, configured }` |
| `GET /api/wallpapers` | Groups with categories and parts |
| `GET /api/thumb/<fileId>` | Cached thumbnail for an indexed file |
| `GET /api/download/<fileId>` | Original file as an attachment |
| `POST /api/admin/uploads/init` | Admin only (`X-Admin-Password` header): create folders + Drive upload sessions |
| `POST /api/admin/uploads/complete` | Admin only: refresh the cached index after uploading |
| `POST /api/admin/groups/delete` | Admin only: trash a whole group (`groupName`, optional `category`, `confirmName`) |
| `POST /api/admin/parts/delete` | Admin only: trash one part (`groupName`, optional `category`, `slot` or `fileName`, `confirmName`) |

Upload init takes wallpaper files as `{slot, name, mimeType, size}` (max 4)
and, for the Icon category, icon files as `{name, mimeType, size}` (max 25
per request; repeat the call to add more). `GET /api/wallpapers` marks each
group with `type: "wallpaper"` or `type: "icon"`; icon parts carry
`kind: "icon"` and a label taken from the file name.
