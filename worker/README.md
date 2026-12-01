# Admin Worker

A one-file Cloudflare Worker that powers the staff admin page at
`https://www.incubatorart.com/#/admin`: add / edit / hide shows, edit the
About, Contact and Press pages, and file or list issue reports. It holds the
GitHub token server-side and commits every change to `data/shows.json` (and
images under `assets/uploads/`) in the repo, so the site redeploys on push. The
browser never sees the token; the Worker authenticates each staff request. The editor exchanges the shared password for a four-hour bearer session. Signing out drops the session and its drafts.

The site finds the Worker through `window.REPORT_ISSUE_ENDPOINT` in
`index.html`.

## Endpoints

Requests require an allowed origin. Sign in with the shared password at `/admin/login` and send the returned session in the Authorization header with the Bearer scheme. The Worker still accepts the password header from older clients. Rotation invalidates existing sessions. Failed authentication is rate-limited at the edge.

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/admin/login` | POST | Validate the password (gates the UI). |
| `/admin/content` | GET | Load the committed programme with staff authentication. |
| `/admin/publication` | GET | Compare a saved commit with the public build revision and report its release state. |
| `/version` | GET | Read the public API contract from an allowed origin. |
| `/admin/health` | GET | Can the Worker reach GitHub? Returns the token's expiry date. The admin page shows a banner from this. |
| `/admin/save-show` | POST | Create or edit a show (+ upsert its artist). |
| `/admin/visibility` | POST | Hide / unhide a show. |
| `/admin/upload` | POST | Stage a content-addressed image blob. A compatible legacy upload writes its own commit. |
| `/admin/save-content` | POST | Save the About / Contact / Press page content. |
| `/admin/issues` | GET | List open reported issues. |
| `/admin/create-issue` | POST | File a new issue from the admin page. |

For a new draft, retain the same `requestId` across retries. For edits, send the originally opened `baseShow` or page section. The Worker merges independent fields and identifies overlapping values for review. The staff editor stages photos and publishes them with the programme in one commit. Saves return their committed programme and Git revision.

For `/admin/save-show`, omit `show.id` to create an exhibition. The Worker
chooses a unique ID, including when an artist has multiple untitled shows.
Send an existing `show.id` to edit; a missing ID returns 404. Omitting
`heroImage` or `artistBio` preserves the stored value; explicitly clearing
them on an edit removes the content. A blank biography on a new exhibition
preserves any existing biography for that artist.

There is no anonymous route any more. The public "Report an issue" button was
removed from the site, and an unauthenticated endpoint that commits files and
opens issues was a spam vector.

## Config (`wrangler.toml`)

| Key | Meaning |
| --- | --- |
| `REPO` | `owner/repo` that content and issues live in. |
| `ALLOWED_ORIGINS` | Comma-separated origins allowed to call the Worker. Must include the live site origin. |
| `ISSUE_LABEL` | Label applied to every created issue (empty to disable). |
| `ADMIN_LIMITER` | Rate-limit binding for wrong-password attempts. |
| `GITHUB_TOKEN` | **Secret** — set with `wrangler secret put`, never in this file. |
| `ADMIN_PASSWORD` | **Secret** — the shared staff password. |

## One-time setup

1. **Create a fine-grained GitHub token** scoped to the one repo:
   GitHub → Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token.
   - Repository access: **only** `no-ahb/incubator-site`.
   - Permissions: **Contents: Read and write**, **Issues: Read and write**, **Actions: Read** for build status.
   - Expiration: choose **1 year** (the maximum). Fine-grained tokens always
     expire; put the date in your calendar. See "Rotate the GitHub token".

2. **Deploy:**

   ```bash
   cd worker
   npx wrangler login
   npx wrangler secret put GITHUB_TOKEN     # paste the token
   npx wrangler secret put ADMIN_PASSWORD   # choose a strong shared password
   npx wrangler deploy
   ```

3. Make sure `window.REPORT_ISSUE_ENDPOINT` in `index.html` is the URL that
   `wrangler deploy` printed.

## Rotate the GitHub token

The admin page warns three weeks before the token expires ("The Worker's
GitHub token expires on …"). Once it has expired every save fails with
"GitHub rejected the Worker's token (401)". To fix:

```bash
# 1. Create a new fine-grained token exactly as in setup step 1.
# 2. Store it and redeploy nothing — secrets take effect immediately:
cd worker
npx wrangler login            # only if it says you're logged out
npx wrangler secret put GITHUB_TOKEN
```

Then reload the admin page; the banner disappears when the new token is seen.
Delete the old token on GitHub afterwards.

## Deploying a code change

The main release builds and tests the site, then compares the live Worker revision with the repository’s Worker tree. A changed backend deploys using the gallery-only credential in the main-only GitHub environment. The release verifies the Worker contract and revision before deploying the GitHub Pages editor. Cloudflare Pages builds the same repository separately.

## Testing locally without touching GitHub

The scratch harness used to verify changes runs the Worker under Node against
a mock GitHub API, so nothing is committed to the real repo:

- `GITHUB_API_BASE` (a var) redirects every GitHub call. Only set it for tests.
- `wrangler dev` also works: create `worker/.dev.vars` (git-ignored) with
  `GITHUB_TOKEN`, `ADMIN_PASSWORD` and optionally `GITHUB_API_BASE`, then
  `npx wrangler dev`. `http://localhost:8000` is already in `ALLOWED_ORIGINS`.

## End-of-show reminder email

Reminders claim a show and end date in the repository before sending. A later run picks up missed days until closing. If delivery fails after the claim, verify delivery before manually retrying. The mail binding and scheduled trigger remain dormant. See the commented blocks at the bottom of `wrangler.toml` and
issue #88 for the Email Routing steps.
