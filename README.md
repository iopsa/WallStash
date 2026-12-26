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
  wallpaper means uploading a folder to Drive; the site picks it up on the
  next index refresh, no redeploy needed.

Files in Drive stay private. The Worker holds the OAuth credentials as
secrets and only serves files that appear in the scanned folder tree.

## Drive layout

Point `ROOT_FOLDER_ID` at a root folder. Groups can sit directly under the
root, or one level deeper inside a category folder:

```
WallStash/                  <- ROOT_FOLDER_ID
  Nature/                   <- category
    Misty Lake/             <- group
      desktop-1.jpg
      desktop-2.jpg
      desktop-3.jpg
      mobile.jpg
  Loose Ends/               <- group, category "General"
    desktop-1.jpg
    desktop-2.jpg
    mobile.jpg
```

File naming inside a group folder:

| Name | Shown as |
| --- | --- |
| `desktop-1`, `desktop-2`, `desktop-3` (or `part-1` … `part-3`) | Desktop Part 1–3 |
| `mobile` (or `phone`) | Mobile |

Any image extension works (`.jpg`, `.png`, `.webp`, …). Files that do not
match a name above fall back to orientation: portrait becomes Mobile,
landscape becomes the next Desktop part. Non-image files are ignored.

## Secrets

Set these four Worker secrets. Never commit their values.

| Secret | What it is |
| --- | --- |
| `GOOGLE_CLIENT_ID` | OAuth client ID for the Drive account |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | Refresh token with Drive read access |
| `ROOT_FOLDER_ID` | ID of the root Drive folder shown above |

Until all four are set, `/api/wallpapers` returns
`503 {"error":"not_configured"}` and the site shows a short notice.

## Deploy (Workers Builds)

1. In the Cloudflare dashboard, open **Workers & Pages → Create → Import a
   repository** and connect the GitHub repo `iopsa/WallStash`.
2. Worker name: `wallstash`. Build command: leave empty.
   Deploy command: `npx wrangler deploy`.
3. After the first deploy, open the Worker → **Settings → Variables and
   Secrets** and add the four secrets from the table above.
4. Optionally attach a custom domain under **Settings → Domains & Routes**.

Pushing to `main` redeploys automatically.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars   # fill in the four values locally
npm run dev
npm test
```

`.dev.vars` is git-ignored. Without it the site still loads and the API
reports `not_configured`.

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | `{ ok, configured }` |
| `GET /api/wallpapers` | Groups with categories and parts |
| `GET /api/thumb/<fileId>` | Cached thumbnail for an indexed file |
| `GET /api/download/<fileId>` | Original file as an attachment |
