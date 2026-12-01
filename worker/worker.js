// Incubator Worker — password-gated admin CMS for the static site.
//
// Two responsibilities, one Worker:
//   1. Admin CMS (POST/GET /admin/*) — lets gallery staff add/edit/hide shows,
//      edit the About/Contact/Press pages and file/view issue reports. Every
//      admin call must carry the correct X-Admin-Password header; the Worker is
//      the real lock (browser gating is cosmetic). Content lives in
//      data/shows.json in the repo; the Worker commits changes to it via the
//      GitHub Contents API and the static site redeploys on push.
//   2. End-of-show reminder (cron) — a scheduled trigger emails the gallery a
//      week before a show ends, so the next show's details get uploaded in time.
//      Inert until Email Routing + the cron are configured (see wrangler.toml).
//
// The old anonymous "report an issue" route (POST /) is gone: the public button
// was removed from the site, and an unauthenticated route that commits files
// and opens issues is a spam vector. Staff file issues from the admin page.
//
// Bindings (see wrangler.toml + `wrangler secret`):
//   GITHUB_TOKEN     secret — fine-grained PAT with Issues:write + Contents:write
//                    on the target repo only. Fine-grained tokens EXPIRE; the
//                    admin page shows the expiry (via /admin/health) so it can
//                    be rotated in time.
//   ADMIN_PASSWORD   secret — shared password staff type into the /admin page.
//   ADMIN_LIMITER    ratelimit binding — caps wrong-password attempts per IP.
//   REPO             var    — "owner/repo" issues + content live in.
//   ALLOWED_ORIGINS  var    — comma-separated origins allowed to call this Worker.
//   ISSUE_LABEL      var    — label applied to every created issue.
//   SEND_EMAIL       send_email binding — Cloudflare Email Routing sender used by
//                    the reminder cron (optional; reminder no-ops when absent).
//   REMINDER_FROM    var    — from address on your Email Routing domain.
//   GITHUB_API_BASE  var    — TEST ONLY: point GitHub calls at a mock server.

import { EmailMessage } from "cloudflare:email";

const GITHUB_API = "https://api.github.com";
const MAX_BODY_CHARS = 20000;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
// Reject oversized payloads before buffering. A 5 MB image inflates ~33% as
// base64 and rides inside JSON, so allow generous headroom over that.
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const SHOWS_PATH = "data/shows.json";
// End-of-show reminder: fire this many days before a show's end date.
const REMINDER_LEAD_DAYS = 7;
const REMINDER_TO = "incubator.enquiries@gmail.com";
const ADMIN_URL = "https://www.incubatorart.com/#/admin";
const EXT_FOR_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function corsHeaders(origin, allowed) {
  const ok = origin && allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0] || "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Password, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

// One GitHub call. Never rejects: a network failure comes back as a
// Response-shaped object with status 0, so every caller handles "GitHub said
// no" and "couldn't reach GitHub" through the same `!res.ok` branch and
// githubFailureMessage(res.status).
async function gh(env, path, init) {
  const base = (env.GITHUB_API_BASE || "").trim().replace(/\/+$/, "") || GITHUB_API;
  try {
    return await fetch(`${base}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "incubator-report-issue",
        ...(init && init.headers),
      },
    });
  } catch (err) {
    console.error("GitHub unreachable:", err && err.message ? err.message : err);
    return { ok: false, status: 0, headers: new Headers(), text: async () => "", json: async () => null };
  }
}

// Explain a failed GitHub response to the admin page. The usual cause is an
// expired fine-grained token (401), which used to surface as "Internal error."
function githubFailureMessage(status) {
  if (status === 401) {
    return "GitHub rejected the Worker's token (401) — it has most likely expired. " +
      "Create a new fine-grained token and run `npx wrangler secret put GITHUB_TOKEN` (see worker/README.md).";
  }
  if (status === 403) {
    return "GitHub refused the request (403) — the Worker's token lacks permission on this repo, or GitHub's rate limit was hit. Check the token's repository access and permissions.";
  }
  if (status === 0) return "Could not reach GitHub. Please try again in a minute.";
  return `GitHub returned an error (${status}). Please try again in a minute.`;
}

// Reject an oversized body before buffering it.
function tooLarge(request) {
  return Number(request.headers.get("Content-Length") || 0) > MAX_REQUEST_BYTES;
}

// "data:image/png;base64,AAAA" -> { mime, base64 } | null
function parseDataUrl(value) {
  if (typeof value !== "string") return null;
  const match = /^data:([^;]+);base64,(.+)$/s.exec(value);
  if (!match) return null;
  return { mime: match[1], base64: match[2] };
}

// UTF-8 <-> base64 helpers (atob/btoa are byte-oriented in Workers).
function decodeBase64Utf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// Constant-time string compare so a wrong password can't be guessed by timing.
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  // Compare against a fixed-length digest of each so length never short-circuits.
  let diff = ba.length ^ bb.length;
  const len = Math.max(ba.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ba[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

// Upload an image (data URL) to the repo under `dir`. Reused by the screenshot
// path and the admin show-image path. Returns { path, downloadUrl, htmlUrl } or
// { error, status } — a bad file is the caller's 400, a GitHub failure a 502.
const BAD_IMAGE = { status: 400, error: "Upload failed: only PNG, JPEG, WEBP or GIF up to 5 MB." };
async function uploadImageToRepo(env, owner, repo, dataUrl, name, dir) {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed || !EXT_FOR_MIME[parsed.mime]) return BAD_IMAGE;
  // base64 length * 3/4 ≈ decoded byte count.
  if (parsed.base64.length * 0.75 > MAX_SCREENSHOT_BYTES) return BAD_IMAGE;

  const ext = EXT_FOR_MIME[parsed.mime];
  const safe =
    (name || "image")
      .replace(/\.[^.]+$/, "") // drop any existing extension; we set our own
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 40) || "image";
  const path = `${dir}/${Date.now()}-${safe}.${ext}`;

  const res = await gh(env, `/repos/${owner}/${repo}/contents/${path}`, {
    method: "PUT",
    body: JSON.stringify({
      message: `Add image ${path}`,
      content: parsed.base64,
    }),
  });
  if (!res.ok) {
    console.error("image upload failed:", res.status, await res.text());
    return { status: 502, error: githubFailureMessage(res.status) };
  }
  const data = await res.json();
  const content = (data && data.content) || {};
  return {
    path,
    downloadUrl: content.download_url || null,
    htmlUrl: content.html_url || null,
  };
}

// Upload an issue screenshot and return the URL to embed in the issue, or null
// (best-effort: the issue is still filed without it). The blob URL
// (github.com/…/blob/…?raw=true) works for a private repo too — the
// raw.githubusercontent.com download_url only renders while the repo is public.
async function uploadScreenshot(env, owner, repo, dataUrl, name) {
  const r = await uploadImageToRepo(env, owner, repo, dataUrl, name || "screenshot", "issue-assets");
  if (r.error) return null;
  return r.htmlUrl ? `${r.htmlUrl}?raw=true` : r.downloadUrl;
}

// Only http(s) links may reach an href on the public site. A bare domain
// ("www.ft.com/…") gets https:// added; anything else (javascript:, data:,
// mailto:, plain text) is dropped. The admin page applies the same rule for
// preview (adNormalizeUrl in js/admin.jsx); this is the trust boundary.
function safeHttpUrl(value) {
  const v = String(value == null ? "" : value).trim();
  if (!v) return "";
  const candidate = /^https?:\/\//i.test(v) ? v
    : /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(v) ? "https://" + v : "";
  try { return new URL(candidate).hostname ? candidate : ""; } catch (_) { return ""; }
}

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[“”"'']/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

// A GitHub read that came back non-OK; carries the status for githubFailureMessage.
class GitHubError extends Error {
  constructor(status, what) {
    super(`${what} failed (${status})`);
    this.status = status;
  }
}

// Read a JSON file from the repo's default branch. Returns { sha, json }.
async function readRepoJson(env, owner, repo, path) {
  const res = await gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`, { method: "GET" });
  if (res.status === 404) return { sha: null, json: null };
  if (!res.ok) throw new GitHubError(res.status, `read ${path}`);
  const data = await res.json();
  if (data.content && data.encoding !== "none") return { sha: data.sha, json: JSON.parse(decodeBase64Utf8(data.content)) };
  const blob = await gh(env, `/repos/${owner}/${repo}/git/blobs/${data.sha}`);
  if (!blob.ok) throw new GitHubError(blob.status, "read programme blob");
  return { sha: data.sha, json: JSON.parse(decodeBase64Utf8((await blob.json()).content)) };
}

async function writeRepoJson(env, owner, repo, path, obj, sha, message) {
  const body = { message, content: encodeBase64Utf8(JSON.stringify(obj, null, 2) + "\n") };
  if (sha) body.sha = sha;
  return gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// Publish the programme and staged image blobs as one fast-forward commit.
async function writeWithImages(env, owner, repo, data, sha, message, images) {
  const prefix = `/repos/${owner}/${repo}`;
  const head = await gh(env, prefix + "/git/ref/heads/main");
  if (!head.ok) return head;
  const parent = (await head.json()).object.sha;
  const atHead = await gh(env, prefix + "/contents/data/shows.json?ref=" + parent);
  if (!atHead.ok) return atHead;
  if ((await atHead.json()).sha !== sha) return new Response(null, {status:409});
  const revision = await gh(env, prefix + "/git/commits/" + parent);
  if (!revision.ok) return revision;
  const tree = [{path:SHOWS_PATH, mode:"100644", type:"blob", content:JSON.stringify(data,null,2) + "\n"}];
  for (const path of new Set(images)) {
    const match = /^assets\/uploads\/([a-f0-9]{40})\.(?:jpg|png|webp|gif)$/.exec(path);
    if (!match) return new Response(null, {status:400});
    tree.push({path, mode:"100644", type:"blob", sha:match[1]});
  }
  const post = (path, body, method="POST") => gh(env, prefix + path, {method,body:JSON.stringify(body)});
  const nextTree = await post("/git/trees", {base_tree:(await revision.json()).tree.sha,tree});
  if (!nextTree.ok) return nextTree;
  const commit = await post("/git/commits", {message,tree:(await nextTree.json()).sha,parents:[parent]});
  if (!commit.ok) return commit;
  const next = (await commit.json()).sha;
  const update = await post("/git/refs/heads/main", {sha:next,force:false}, "PATCH");
  if (update.status === 422) return new Response(null,{status:409});
  return update.ok ? Response.json({commit:{sha:next}}) : update;
}

function equalField(a,b) { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); }
function conflict(field, current, desired) {
  return {status:409,error:"Another editor changed " + field + ".",conflict:{field,current:current ?? null,desired:desired ?? null}};
}
function mergeEditedFields(base, current, desired, approved = {}) {
  const merged = {...desired};
  for (const field of new Set([...Object.keys(base), ...Object.keys(current), ...Object.keys(desired)])) {
    if (equalField(base[field],current[field])) continue;
    if (!equalField(base[field],desired[field]) && !equalField(current[field],desired[field])) {
      if (approved && Object.hasOwn(approved,field) && equalField(approved[field],current[field])) continue;
      return conflict(field,current[field],desired[field]);
    }
    if (current[field] === undefined) delete merged[field]; else merged[field] = current[field];
  }
  return {merged};
}

// Read-modify-write a JSON file with a single retry on a concurrent-edit (409)
// conflict. `mutate(data)` edits `data` in place and returns either
// { message } (commit it) or { status, error } (abort with that response).
// Returns { ok: true } or { status, error } for the caller to surface.
async function commitJsonUpdate(env, owner, repo, path, mutate, images = []) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let sha, data;
    try {
      ({ sha, json: data } = await readRepoJson(env, owner, repo, path));
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      console.error("read failed:", err.message);
      return { status: 502, error: githubFailureMessage(err.status) };
    }
    if (!data) return { status: 500, error: `${path} not found in repo.` };

    const outcome = mutate(data);
    if (outcome.error) return outcome;

    if (outcome.replay) {
      const commits = await gh(env, `/repos/${owner}/${repo}/commits?path=data%2Fshows.json&per_page=100`, {method:"GET"});
      const history = commits.ok ? await commits.json() : [];
      const original = Array.isArray(history) && history.find(entry=>entry.commit?.message?.endsWith("Draft " + outcome.replay));
      return {ok:true,commit:original?.sha || null,data};
    }
    const res = images.length ? await writeWithImages(env, owner, repo, data, sha, outcome.message, images) :
      await writeRepoJson(env, owner, repo, path, data, sha, outcome.message);
    if (res.ok) return { ok:true, commit:(await res.json()).commit?.sha, data };
    if (res.status === 409) { if (attempt === 0) continue; return {status:409,error:"The programme changed during the save. Retry to use the latest version."}; } // stale sha — reread and retry
    const detail = await res.text();
    console.error("commit failed:", res.status, detail);
    return { status: 502, error: githubFailureMessage(res.status) };
  }
  return { status: 409, error: "Save conflicted, please try again." };
}

// Create a labelled GitHub issue from { title, body, screenshot?, screenshotName? }
// for the password-gated admin composer (handleAdminCreateIssue).
async function createLabeledIssue(env, owner, repo, payload, cors) {
  const title = String(payload.title || "").trim().slice(0, 200);
  let body = String(payload.body || "").trim();
  if (!title || !body) {
    return json({ ok: false, error: "Title and description are required." }, 400, cors);
  }
  if (body.length > MAX_BODY_CHARS) body = body.slice(0, MAX_BODY_CHARS);

  if (payload.screenshot) {
    const url = await uploadScreenshot(env, owner, repo, payload.screenshot, payload.screenshotName);
    if (url) body = `![screenshot](${url})\n\n[Screenshot](${url})\n\n${body}`;
  }

  const issueBody = { title, body };
  const label = (env.ISSUE_LABEL || "").trim();
  if (label) issueBody.labels = [label];

  const res = await gh(env, `/repos/${owner}/${repo}/issues`, {
    method: "POST",
    body: JSON.stringify(issueBody),
  });

  if (!res.ok) {
    const detail = await res.text();
    console.error("GitHub issue create failed:", res.status, detail);
    return json({ ok: false, error: githubFailureMessage(res.status) }, 502, cors);
  }

  const issue = await res.json();
  return json({ ok: true, url: issue.html_url, number: issue.number }, 200, cors);
}

/* ===========================================================================
   ADMIN  (POST/GET /admin/*)  — password-gated
   =========================================================================== */

// A short-lived staff session is invalidated when the shared password rotates.
async function sessionSignature(secret, value) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC",key,enc.encode("incubator-staff:" + value)));
  return Array.from(signature,b=>b.toString(16).padStart(2,"0")).join("");
}
async function issueSession(env) {
  const value = "v1." + (Math.floor(Date.now()/1000)+14400) + "." + crypto.randomUUID();
  return value + "." + await sessionSignature(env.GITHUB_TOKEN + ":" + env.ADMIN_PASSWORD,value);
}
async function validSession(request,env) {
  const token = (request.headers.get("Authorization") || "").match(/^Bearer (v1\.(\d{10})\.[0-9a-f-]{36})\.([a-f0-9]{64})$/);
  return token && +token[2] > Date.now()/1000 && safeEqual(await sessionSignature(env.GITHUB_TOKEN + ":" + env.ADMIN_PASSWORD,token[1]),token[3]);
}
// Returns null when authorised, or a Response when it should be rejected.
// Wrong passwords are counted per client IP through the ADMIN_LIMITER binding
// (wrangler.toml) so the shared password can't be brute-forced from a script;
// a correct password never touches the counter. Absent binding = no limit
// (local dev).
async function requireAdmin(request, env, cors, passwordOnly = false) {
  if (!env.ADMIN_PASSWORD) {
    return json({ ok: false, error: "Admin not configured (missing ADMIN_PASSWORD)." }, 500, cors);
  }
  if (!passwordOnly && await validSession(request,env)) return null;
  const provided = request.headers.get("X-Admin-Password") || "";
  if (!safeEqual(provided, env.ADMIN_PASSWORD)) {
    if (env.ADMIN_LIMITER) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const { success } = await env.ADMIN_LIMITER.limit({ key: ip });
      if (!success) {
        return json({ ok: false, error: "Too many wrong passwords. Please wait a minute and try again." }, 429, cors);
      }
    }
    return json({ ok: false, error: "Incorrect password." }, 401, cors);
  }
  return null;
}

function adminRepo(env) {
  const [owner, repo] = (env.REPO || "").trim().split("/");
  return { owner, repo };
}

// Auth + REPO config gate shared by the write/read admin handlers. Returns
// { owner, repo } when good, or { error: Response } to return immediately.
async function adminGate(request, env, cors) {
  const denied = await requireAdmin(request, env, cors);
  if (denied) return { error: denied };
  const { owner, repo } = adminRepo(env);
  if (!owner || !repo) {
    return { error: json({ ok: false, error: "Server not configured (missing REPO)." }, 500, cors) };
  }
  return { owner, repo };
}

// Parse a JSON body, returning { payload } or { error: Response }.
async function readJsonBody(request, cors) {
  try {
    if (tooLarge(request)) return {error:json({error:"Submission too large."},413,cors)};
    const reader = request.body?.getReader();
    if (!reader) return {error:json({error:"Missing submission."},400,cors)};
    const decoder = new TextDecoder(), chunks = [];
    let size=0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>MAX_REQUEST_BYTES) { await reader.cancel(); return {error:json({error:"Submission too large."},413,cors)}; }
      chunks.push(decoder.decode(value,{stream:true}));
    }
    const payload = JSON.parse(chunks.join("") + decoder.decode());
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {error:json({error:"Expected a form submission."},400,cors)};
    return {payload};
  } catch (_) {
    return { error: json({ ok: false, error: "Invalid JSON." }, 400, cors) };
  }
}

// POST /admin/login — validate password only (used to gate the UI).
async function handleAdminLogin(request, env, cors) {
  const denied = await requireAdmin(request, env, cors, true);
  if (denied) return denied;
  return json({ ok:true, session:await issueSession(env), contract:2 }, 200, cors);
}

// GET /admin/health — can the Worker still talk to GitHub? A read-only probe of
// the repo; reports the token's expiry (GitHub returns it as a response header
// for fine-grained tokens) so the admin page can warn before saves start
// failing. Never throws: a broken token is a *result* here, not an error.
async function handleAdminHealth(request, env, cors) {
  const gate = await adminGate(request, env, cors);
  if (gate.error) return gate.error;
  const { owner, repo } = gate;

  const github = { ok: false, status: 0, tokenExpires: null, error: "" };
  if (!env.GITHUB_TOKEN) {
    github.error = "Server not configured (missing GITHUB_TOKEN).";
    return json({ ok: true, github }, 200, cors);
  }
  const res = await gh(env, `/repos/${owner}/${repo}`, { method: "GET" });
  github.status = res.status;
  github.ok = res.ok;
  const exp = res.headers.get("github-authentication-token-expiration");
  if (exp) {
    const d = new Date(exp);
    github.tokenExpires = isNaN(d.getTime()) ? exp : d.toISOString();
  }
  if (!res.ok) github.error = githubFailureMessage(res.status);
  return json({ ok: true, github }, 200, cors);
}

// POST /admin/upload — upload one image, return its repo-relative path.
// Body: { image: dataURL, name, showId }.
async function handleAdminUpload(request, env, cors) {
  const gate = await adminGate(request, env, cors);
  if (gate.error) return gate.error;
  const { owner, repo } = gate;

  if (tooLarge(request)) return json({ ok: false, error: "Image too large." }, 413, cors);

  const body = await readJsonBody(request, cors);
  if (body.error) return body.error;
  const payload = body.payload;

  if (payload.stage === true) {
    const parsed = parseDataUrl(payload.image);
    if (!parsed || !EXT_FOR_MIME[parsed.mime] || parsed.base64.length * 0.75 > MAX_SCREENSHOT_BYTES) return json(BAD_IMAGE,400,cors);
    const result = await gh(env, `/repos/${owner}/${repo}/git/blobs`, {method:"POST",body:JSON.stringify({content:parsed.base64,encoding:"base64"})});
    if (!result.ok) return json({error:githubFailureMessage(result.status)},502,cors);
    const sha = (await result.json()).sha;
    if (!/^[0-9a-f]{40}$/.test(sha)) return json({error:"Image storage returned an invalid receipt."},502,cors);
    return json({ok:true,path:"assets/uploads/" + sha + "." + EXT_FOR_MIME[parsed.mime]},200,cors);
  }
  const showId = slugify(payload.showId) || "misc";
  const result = await uploadImageToRepo(env, owner, repo, payload.image, payload.name, `assets/shows/${showId}`);
  if (result.error) return json({...result,ok:false}, result.status, cors);
  return json({ ok: true, path: result.path }, 200, cors);
}

// Canonical, whitelist-only sanitiser for rich text (press releases & bios).
// The admin editor already emits a clean canonical string; this is the trust
// boundary that also defends against a hand-crafted POST (e.g. if the admin
// password leaks). Without a DOM we tokenise tags and re-emit *canonical
// literals* only — attacker-controlled attribute text is never passed through,
// so the output can only ever contain <p>/<blockquote>/<strong>/<em>/<br> plus
// text. Allowed <p> classes: attrib, byline, indent. The public renderer
// re-canonicalises again, so this is defence in depth.
const RICH_BLOCK_TAGS = { p: "p", div: "p", blockquote: "blockquote", h1: "p", h2: "p", h3: "p", h4: "p", h5: "p", h6: "p", li: "p" };
const RICH_INLINE_TAGS = { strong: "strong", b: "strong", em: "em", i: "em" };
function richClassAttr(tagText) {
  const m = /class\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tagText);
  if (!m) return "";
  const v = (m[2] || m[3] || m[4] || "").toLowerCase();
  const cls = /\b(attrib|byline|indent)\b/.exec(v);
  return cls ? ' class="' + cls[1] + '"' : "";
}
function sanitizeRichHtml(input) {
  const s = String(input == null ? "" : input);
  let out = "";
  const re = /<[^>]*>/g;
  let last = 0, m;
  // Keep existing entities stable across saves; escaping every ampersand made
  // quotes and ampersands accumulate visible "&amp;" layers on every edit.
  const emitText = (t) => { if (t) out += t.replace(/&(?!(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
  while ((m = re.exec(s))) {
    emitText(s.slice(last, m.index));
    last = re.lastIndex;
    const tagText = m[0];
    const tm = /^<\s*(\/?)\s*([a-zA-Z0-9]+)/.exec(tagText);
    if (!tm) continue; // comment / doctype / stray "<>" → drop
    const closing = tm[1] === "/";
    const name = tm[2].toLowerCase();
    if (name === "br") { if (!closing) out += "<br>"; continue; }
    if (RICH_INLINE_TAGS[name]) { out += closing ? "</" + RICH_INLINE_TAGS[name] + ">" : "<" + RICH_INLINE_TAGS[name] + ">"; continue; }
    if (RICH_BLOCK_TAGS[name]) {
      const tag = RICH_BLOCK_TAGS[name];
      out += closing ? "</" + tag + ">" : "<" + tag + (tag === "p" ? richClassAttr(tagText) : "") + ">";
      continue;
    }
    // any other tag (script, img, style, a, on*-bearing, …) is dropped entirely
  }
  emitText(s.slice(last));
  return out.trim();
}

// Accept rich text as either the new canonical HTML string (sanitised) or the
// legacy array of plain paragraph strings (kept as-is for un-migrated content).
function normalizeRich(value) {
  if (typeof value === "string") {
    const html = sanitizeRichHtml(value);
    return html.replace(/<[^>]*>|&nbsp;|&#160;|&#x[aA]0;/g, "").trim() ? html : "";
  }
  if (Array.isArray(value)) return value.filter((p) => typeof p === "string" && p.trim()).map((p) => p.trim());
  return "";
}

// Build a clean show entry from posted fields, preserving the field shape the
// site reads. Unknown fields are dropped.
function validImagePath(path) {
  if (typeof path !== "string") return false;
  return /^assets\/[\w./ -]+\.(?:jpe?g|png|webp|gif|avif)$/i.test(path) && !path.split("/").includes("..");
}
function validSection(name,value) {
  const record = v => v && typeof v === "object" && !Array.isArray(v);
  const strings = v => Array.isArray(v) && v.every(x=>typeof x==="string");
  if(name==="press") return Array.isArray(value) && value.every(g=>record(g) && /^[1-9]\d{3}$/.test(g.year) && Array.isArray(g.items) &&
    g.items.every(it=>record(it) && typeof it.title==="string" && it.title.trim() && (!it.href || safeHttpUrl(it.href))));
  if(!record(value)) return false;
  if(name==="about") return (typeof value.paragraphs==="string" || strings(value.paragraphs)) && (!value.image || validImagePath(value.image)) &&
    Array.isArray(value.team) && value.team.every(m=>record(m) && typeof m.name==="string" && typeof m.role==="string");
  return ["addressLines","hours"].every(k=>strings(value[k]) || typeof value[k]==="string") &&
    ["instagramUrl","mailingListUrl"].every(k=>!value[k] || safeHttpUrl(value[k])) &&
    Object.keys(value).every(k=>["addressLines","hours"].includes(k) || typeof value[k]==="string");
}
function normalizeShow(input) {
  // Group shows have no single artist: the title names the show and the
  // participant list carries the artists, so there's no per-artist page to key.
  const isGroup = !!input.isGroup;
  const title = String(input.title || "").trim();
  // A group show has no single artist; fall back to the title so the field is
  // never empty (the site uses `artist` as a display fallback).
  const artist = String(input.artist || "").trim() || (isGroup ? title : "");
  const id = slugify(input.id) || slugify(isGroup ? title : artist + " " + title);
  const artistId = isGroup ? null : (slugify(input.artistId) || slugify(artist));

  // Rich text: new canonical HTML string, or legacy plain-paragraph array.
  const pressRelease = normalizeRich(input.pressRelease);

  const installation = Array.isArray(input.installation)
    ? input.installation.filter((s) => typeof s === "string" && s)
    : [];

  const show = {
    id,
    artistId,
    artist,
    title,
    dates: String(input.dates || "").trim(),
    startISO: String(input.startISO || "").trim(),
    endISO: String(input.endISO || "").trim(),
    // No "current" pin: the home page now picks the lead show purely by date, so
    // the flag is obsolete and deliberately not stored (#90).
    palette: String(input.palette || "sap").trim() || "sap",
    pressRelease,
    installation,
  };
  if (isGroup) {
    show.isGroup = true;
    show.groupArtists = Array.isArray(input.groupArtists)
      ? input.groupArtists.map((s) => String(s).trim()).filter(Boolean)
      : [];
  }
  // The opening note is always carried (possibly empty) so an edit can clear it
  // through the merge; dropEmptyOptional() removes blank keys before save. The
  // private-view link has no form field, so it is only touched when posted.
  show.openingNote = String(input.openingNote || "").trim();
  if (input.privateView) show.privateView = safeHttpUrl(input.privateView);
  if (Object.prototype.hasOwnProperty.call(input, "heroImage")) {
    show.heroImage = String(input.heroImage || "").trim();
  }
  // An older admin that does not send press must preserve existing coverage;
  // an explicit empty array removes all articles.
  if (Object.prototype.hasOwnProperty.call(input, "press")) {
    show.press = normalizePressItems(input.press);
  }
  // Visibility is managed solely via /admin/visibility, never the show form, so
  // `hidden` is deliberately not read here — save-show preserves the prior flag.
  return show;
}

// Optional show fields that an edit may clear: stored only when non-empty.
const OPTIONAL_SHOW_KEYS = ["openingNote", "privateView", "heroImage"];
function dropEmptyOptional(show) {
  for (const k of OPTIONAL_SHOW_KEYS) if (!show[k]) delete show[k];
  return show;
}

// POST /admin/save-show — create or update a show (and upsert its artist).
// Body: { show: {...fields}, artistBio?: string|string[] }.
async function handleAdminSaveShow(request, env, cors) {
  const gate = await adminGate(request, env, cors);
  if (gate.error) return gate.error;
  const { owner, repo } = gate;

  const body = await readJsonBody(request, cors);
  if (body.error) return body.error;
  const payload = body.payload;

  const input = payload.show || {};
  if (!input || typeof input!=="object" || Array.isArray(input) ||
      (input.installation !== undefined && !Array.isArray(input.installation)) ||
      (input.groupArtists !== undefined && (!Array.isArray(input.groupArtists) || input.groupArtists.some(n=>typeof n!=="string")))) return json({error:"Invalid exhibition fields."},400,cors);
  const requestId = payload.requestId;
  const fingerprint = !input.id && requestId ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(JSON.stringify([normalizeShow(input),payload.artistBio ?? null])))),v=>v.toString(16).padStart(2,"0")).join("") : null;
  if (requestId !== undefined && !/^[0-9a-f-]{36}$/i.test(requestId)) return json({error:"Invalid draft ID."},400,cors);
  if ([input.startISO,input.endISO].some(v=>v && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0,10)!==v)) ||
      (input.startISO && input.endISO && input.endISO < input.startISO)) return json({error:"Check the exhibition dates."},400,cors);
  let show = normalizeShow(input);
  const isEdit = !!(payload.show && payload.show.id);
  const baseId = show.id;
  if (Object.prototype.hasOwnProperty.call(payload.show || {}, "press") &&
      (!Array.isArray(payload.show.press) || show.press.some((it) => !it.title || !it.href))) {
    return json({ ok: false, error: "Every press article needs a title and a valid web link." }, 400, cors);
  }
  // Solo shows may be announced before they have a title (#125); group shows
  // are named by their title.
  if (show.isGroup ? !show.title : !show.artist) {
    return json({ ok: false, error: show.isGroup ? "A group show needs a title." : "Artist is required." }, 400, cors);
  }
  if (!baseId) return json({ ok: false, error: "The exhibition needs a name containing letters or numbers." }, 400, cors);

  // Rich text: new canonical HTML string, or legacy plain-paragraph array.
  const bio = normalizeRich(payload.artistBio);
  const hasBioUpdate = Object.prototype.hasOwnProperty.call(payload, "artistBio");
  const bioHasContent = !!bio && bio.length > 0; // string or array both use .length
  let savedBio;

  const result = await commitJsonUpdate(env, owner, repo, SHOWS_PATH, (data) => {
    data.exhibitions = Array.isArray(data.exhibitions) ? data.exhibitions : [];
    data.artists = Array.isArray(data.artists) ? data.artists : [];

    // An omitted ID means create, even when the artist/title slug is already
    // used. Recalculate after a concurrent-write retry against the latest IDs.
    show = normalizeShow(input);
    if (!isEdit) {
      const prior = requestId && data.exhibitions.find(e=>e.adminCreateKey === requestId);
      if (prior) {
        if (prior.adminCreateFingerprint !== fingerprint) return {status:409,error:"This draft was already saved. Review the saved show before applying the changes from this retry.",
          existingId:prior.id,savedShow:prior,savedBio:data.artists.find(a=>a.id===prior.artistId)?.bio ?? null};
        show = prior; return {replay:requestId};
      }
      if (requestId) { show.adminCreateKey = requestId; show.adminCreateFingerprint = fingerprint; }
      const used = new Set([...data.exhibitions, ...(data.archive || [])].map((e) => e.id));
      show.id = baseId;
      for (let suffix = 2; used.has(show.id); suffix++) show.id = baseId + "-" + suffix;
    }
    const idx = data.exhibitions.findIndex((e) => e.id === show.id);
    if (isEdit && idx < 0) return { status: 404, error: "This exhibition no longer exists. Reload the list before editing." };
    // Allow existing historical references to survive an unrelated edit.
    const oldImages = [data.exhibitions[idx]?.heroImage,...(data.exhibitions[idx]?.installation || [])];
    if ([show.heroImage,...show.installation].some(path=>path && !oldImages.includes(path) && !validImagePath(path))) {
      return {status:400,error:"Choose an uploaded exhibition image before saving."};
    }
    const prevArtistId = idx >= 0 ? data.exhibitions[idx].artistId : null;
    if (idx >= 0) {
      const stored = data.exhibitions[idx], original = payload.baseShow || stored;
      if (!Object.hasOwn(input,"palette")) show.palette = original.palette || "sap";
      if (!show.isGroup && !original.isGroup && original.artistId && original.artist === show.artist) show.artistId=original.artistId;
    }
    if (idx >= 0 && payload.baseShow) {
      const merged = mergeEditedFields(normalizeShow(payload.baseShow), normalizeShow(data.exhibitions[idx]), show, payload.approved);
      if (merged.error) return merged;
      show = merged.merged;
      if (hasBioUpdate && Object.hasOwn(payload,"baseBio")) {
        const current = data.artists.find(a=>a.id===show.artistId)?.bio;
        const originalBio = show.artistId === payload.baseShow.artistId ? payload.baseBio : payload.targetBio;
        if (!equalField(current,originalBio) && !equalField(current,bio) &&
          !(Object.hasOwn(payload.approved || {},"artistBio") && equalField(payload.approved.artistBio,current))) return conflict("artistBio",current,bio);
      }
    }
    if (idx >= 0) {
      // Editing: always carry the prior hidden flag (the form never sets it).
      const merged = { ...data.exhibitions[idx], ...show };
      if (data.exhibitions[idx].hidden) merged.hidden = true;
      // normalizeShow only emits the group fields for a group show, so a
      // group→solo edit would otherwise keep the stale flags from the merge.
      if (!show.isGroup) { delete merged.isGroup; delete merged.groupArtists; }
      data.exhibitions[idx] = dropEmptyOptional(merged);
    } else {
      data.exhibitions.unshift(dropEmptyOptional(show));
    }

    // Upsert the artist record so the artist page + link work. Group shows have
    // no single artist (artistId is null), so there's nothing to upsert.
    if (show.artistId) {
      const aIdx = data.artists.findIndex((a) => a.id === show.artistId);
      if (aIdx >= 0) {
        if (hasBioUpdate && (isEdit || bioHasContent)) data.artists[aIdx].bio = bio;
        if (!data.artists[aIdx].name) data.artists[aIdx].name = show.artist;
      } else {
        data.artists.push({ id: show.artistId, name: show.artist, bio: bioHasContent ? bio : [] });
      }
      savedBio = data.artists.find((a) => a.id === show.artistId).bio;
    }

    // If this edit moved the show off its old artist (solo→group, or an artist
    // rename), drop the now-orphaned artist record when no show references it —
    // otherwise a direct /artists/<id> URL would resolve to a dead page.
    if (prevArtistId && prevArtistId !== show.artistId &&
        ![...data.exhibitions,...(data.archive || [])].some(e => e.artistId === prevArtistId ||
          (e.groupArtists || []).some(name => slugify(name) === prevArtistId ||
            name.trim().toLowerCase() === data.artists.find(a=>a.id===prevArtistId)?.name?.trim().toLowerCase()))) {
      data.artists = data.artists.filter((a) => a.id !== prevArtistId);
    }

    return { message: `Admin: save show "${show.title || show.artist}"` + (!isEdit && requestId ? "\n\nDraft " + requestId : "") };
  }, [show.heroImage,...show.installation].filter(path=>path?.startsWith("assets/uploads/")));

  if (result.error) return json({...result,ok:false}, result.status, cors);
  return json({ ok: true, commit:result.commit, site:result.data, id: show.id, press: show.press || [], artistBio: savedBio }, 200, cors);
}

/* ---------------------------------------------------------------------------
   PAGE CONTENT (About / Contact / Press) — admin-editable singletons + list.
   Each normaliser keeps only the fields the site reads and coerces types, so a
   malformed post can't corrupt shows.json. Mirrors normalizeShow().
   ------------------------------------------------------------------------- */
function strArray(v) {
  if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function normalizeAbout(input) {
  const src = input && typeof input === "object" ? input : {};
  const team = Array.isArray(src.team)
    ? src.team
        .map((m) => ({ name: String((m && m.name) || "").trim(), role: String((m && m.role) || "").trim() }))
        .filter((m) => m.name || m.role)
    : [];
  return {
    // Paragraphs may arrive as an array or a blank-line-separated string.
    paragraphs: typeof src.paragraphs === "string"
      ? src.paragraphs.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
      : strArray(src.paragraphs),
    image: String(src.image || "").trim(),
    team,
  };
}

function normalizeContact(input) {
  const src = input && typeof input === "object" ? input : {};
  const s = (k) => String(src[k] || "").trim();
  return {
    addressLines: strArray(src.addressLines),
    hours: strArray(src.hours),
    enquiriesEmail: s("enquiriesEmail"),
    pressEmail: s("pressEmail"),
    internshipText: s("internshipText"),
    instagramUrl: safeHttpUrl(src.instagramUrl),
    instagramHandle: s("instagramHandle"),
    mailingListUrl: safeHttpUrl(src.mailingListUrl),
    mapQuery: s("mapQuery"),
    mapCaption: s("mapCaption"),
  };
}

function normalizePressItems(input) {
  return Array.isArray(input) ? input.map((it) => ({
    pub: String((it && it.pub) || "").trim(),
    title: String((it && it.title) || "").trim(),
    href: safeHttpUrl(it && it.href),
  })) : [];
}

function normalizePress(input) {
  if (!Array.isArray(input)) return [];
  return input
    .map((group) => {
      const year = parseInt((group && group.year) || 0, 10) || 0;
      const items = normalizePressItems(group && group.items)
        .filter((it) => it.title || it.pub || it.href);
      return { year, items };
    })
    .filter((g) => g.year && g.items.length)
    // Merge groups sharing a year so saved data stays canonical — one heading
    // per year on the Press page (#110).
    .reduce((acc, g) => {
      const prev = acc.find((x) => x.year === g.year);
      if (prev) prev.items.push(...g.items);
      else acc.push(g);
      return acc;
    }, [])
    .sort((a, b) => b.year - a.year);
}

// POST /admin/save-content — update any of { about, contact, press } in one
// commit. Only the keys present in the body are written.
async function handleAdminSaveContent(request, env, cors) {
  const gate = await adminGate(request, env, cors);
  if (gate.error) return gate.error;
  const { owner, repo } = gate;

  const body = await readJsonBody(request, cors);
  if (body.error) return body.error;
  const payload = body.payload || {};

  const hasAbout = Object.prototype.hasOwnProperty.call(payload, "about");
  const hasContact = Object.prototype.hasOwnProperty.call(payload, "contact");
  const hasPress = Object.prototype.hasOwnProperty.call(payload, "press");
  if (!hasAbout && !hasContact && !hasPress) {
    return json({ ok: false, error: "Nothing to save." }, 400, cors);
  }

  const result = await commitJsonUpdate(env, owner, repo, SHOWS_PATH, (data) => {
    const sections = [];
    for (const [name,normalize] of Object.entries({about:normalizeAbout,contact:normalizeContact,press:normalizePress})) {
      if (!Object.hasOwn(payload,name)) continue;
      if (!validSection(name,payload[name])) return {status:400,error:"Check the " + name + " fields before saving."};
      const desired = normalize(payload[name]);
      if (payload.base && Object.hasOwn(payload.base,name) && !equalField(payload.base[name],data[name])) {
        if (name === "press") {
          if (!equalField(desired,data[name]) && !(Object.hasOwn(payload.approved || {},name) && equalField(payload.approved[name],data[name]))) return conflict(name,data[name],desired);
        } else {
          const changes = mergeEditedFields(normalize(payload.base[name]), normalize(data[name]), desired, payload.approved);
          if (changes.error) return changes;
          Object.assign(desired,changes.merged);
        }
      }
      data[name] = desired;
      sections.push(name);
    }
    return { message: `Admin: update ${sections.join(", ")}` };
  }, [payload.about?.image].filter(path=>typeof path === "string" && path.startsWith("assets/uploads/")));
  if (result.error) return json({...result,ok:false},result.status,cors);
  return json({ok:true,commit:result.commit,site:result.data},200,cors);
}

// POST /admin/visibility — { id, hidden:boolean }.
async function handleAdminVisibility(request, env, cors) {
  const gate = await adminGate(request, env, cors);
  if (gate.error) return gate.error;
  const { owner, repo } = gate;

  const body = await readJsonBody(request, cors);
  if (body.error) return body.error;
  const payload = body.payload;

  const id = slugify(payload.id);
  const hidden = !!payload.hidden;
  if (!id) return json({ ok: false, error: "Missing show id." }, 400, cors);

  const result = await commitJsonUpdate(env, owner, repo, SHOWS_PATH, (data) => {
    const list = Array.isArray(data.exhibitions) ? data.exhibitions : [];
    const idx = list.findIndex((e) => e.id === id);
    if (idx < 0) return { status: 404, error: "Show not found." };
    if (hidden) list[idx].hidden = true;
    else delete list[idx].hidden;
    return { message: `Admin: ${hidden ? "hide" : "unhide"} "${list[idx].title}"` };
  });

  if (result.error) return json({...result,ok:false}, result.status, cors);
  return json({ ok:true, id, hidden, commit:result.commit, site:result.data }, 200, cors);
}

// POST /admin/create-issue — password-gated issue creation from the admin panel.
// Opens the same labelled issue as the public report endpoint, but behind the
// admin password (Body: { title, body }).
async function handleAdminCreateIssue(request, env, cors) {
  const gate = await adminGate(request, env, cors);
  if (gate.error) return gate.error;
  if (!env.GITHUB_TOKEN) {
    return json({ ok: false, error: "Server not configured (missing token)." }, 500, cors);
  }
  if (tooLarge(request)) return json({ ok: false, error: "Payload too large." }, 413, cors);
  const body = await readJsonBody(request, cors);
  if (body.error) return body.error;
  return await createLabeledIssue(env, gate.owner, gate.repo, body.payload, cors);
}

// GET /admin/issues — list open reported issues.
async function handleAdminIssues(request, env, cors) {
  const gate = await adminGate(request, env, cors);
  if (gate.error) return gate.error;
  const { owner, repo } = gate;

  const label = (env.ISSUE_LABEL || "").trim();
  const q = `state=open&per_page=50&sort=created&direction=desc` + (label ? `&labels=${encodeURIComponent(label)}` : "");
  const res = await gh(env, `/repos/${owner}/${repo}/issues?${q}`, { method: "GET" });
  if (!res.ok) {
    const detail = await res.text();
    console.error("issues list failed:", res.status, detail);
    return json({ ok: false, error: githubFailureMessage(res.status) }, 502, cors);
  }
  const raw = await res.json();
  const issues = (Array.isArray(raw) ? raw : [])
    .filter((it) => !it.pull_request) // the issues endpoint also returns PRs
    .map((it) => ({
      number: it.number,
      title: it.title,
      url: it.html_url,
      createdAt: it.created_at,
      comments: it.comments,
    }));
  return json({ ok: true, issues }, 200, cors);
}

/* ===========================================================================
   END-OF-SHOW REMINDER  (cron)  — email a week before a show ends
   =========================================================================== */

// ISO date (YYYY-MM-DD) n days from now, UTC.
function isoDaysFromNow(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Strip CR/LF so an interpolated value can't inject extra email headers.
function headerSafe(s) {
  return String(s).replace(/[\r\n]+/g, " ").trim();
}

// Minimal RFC 5322 message. CRLF line endings; blank line before the body.
function buildReminderMime(from, to, subject, body) {
  const domain = headerSafe(from.split("@")[1] || "incubator.local");
  return [
    `From: Incubator <${headerSafe(from)}>`,
    `To: ${headerSafe(to)}`,
    `Subject: ${headerSafe(subject)}`,
    `Message-ID: <${Date.now()}.reminder@${domain}>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    body,
  ].join("\r\n");
}

// Claim eligible reminders once. A later daily run catches missed days before
// the actual closing date. Delivery remains disabled until email is configured.
async function handleScheduled(env) {
  const from = (env.REMINDER_FROM || "").trim();
  if (!env.SEND_EMAIL || !from || !env.GITHUB_TOKEN) return;
  const { owner, repo } = adminRepo(env);
  if (!owner || !repo) return;

  let data;
  try {
    ({ json: data } = await readRepoJson(env, owner, repo, SHOWS_PATH));
  } catch (err) {
    console.error("Reminder: could not read shows.json:", err && err.message ? err.message : err);
    return;
  }
  const shows = data && Array.isArray(data.exhibitions) ? data.exhibitions : [];
  const target = isoDaysFromNow(REMINDER_LEAD_DAYS), today = isoDaysFromNow(0);
  const ending = shows.filter(e => !e.hidden && e.endISO >= today && e.endISO <= target);

  for (const show of ending) {
    const name = show.title || show.artist || "the current exhibition";
    const when = show.dates || target;
    const subject = `Reminder: “${name}” ends ${when} — upload the next show`;
    const body =
      `“${name}” ends on ${when} on ${show.endISO}.\n\n` +
      `Please add the next exhibition's details on the admin page so the site ` +
      `switches over in time:\n${ADMIN_URL}\n\n` +
      `Until the next show is published, the site will label this one ` +
      `“Most recent exhibition”.\n`;
    try {
      // Atomically claim each show/date once, even on overlapping cron runs.
      // An ambiguous mail response requires checking delivery before a manual retry.
      const key = "ops/reminders/" + slugify(show.id) + "-" + show.endISO + ".json";
      const claim = await writeRepoJson(env,owner,repo,key,{claimedAt:new Date().toISOString()},null,"Reserve gallery reminder");
      if (!claim.ok) {
        if (claim.status===422 || claim.status===409) continue;
        throw new Error("Reminder claim failed (" + claim.status + ")");
      }
      await env.SEND_EMAIL.send(
        new EmailMessage(from, REMINDER_TO, buildReminderMime(from, REMINDER_TO, subject, body))
      );
      console.log(`Reminder sent for "${name}" (ends ${when}).`);
    } catch (err) {
      console.error("Reminder email failed:", err && err.message ? err.message : err);
    }
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env));
  },

  async fetch(request, env) {
    const allowed = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin, allowed);
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // Fail closed: require the request's Origin to be explicitly allow-listed.
    // An empty ALLOWED_ORIGINS or a missing Origin header is rejected, so a
    // misconfigured deploy can never become an open, anonymous relay.
    if (!allowed.includes(origin)) {
      return json({ ok: false, error: "Origin not allowed." }, 403, cors);
    }

    try {
      // Admin routes (all password-gated inside their handlers).
      if (path === "/version" && request.method === "GET") return json({contract:2,revision:env.RELEASE || null},200,cors);
      if (path === "/admin/content" && request.method === "GET") {
        const gate = await adminGate(request,env,cors);
        if (gate.error) return gate.error;
        const stored = await readRepoJson(env,gate.owner,gate.repo,SHOWS_PATH);
        return json({ok:true,site:stored.json},200,cors);
      }
      if (path === "/admin/publication" && request.method === "GET") {
        const gate = await adminGate(request,env,cors);
        if (gate.error) return gate.error;
        const params = new URL(request.url).searchParams;
        const saved = params.get("saved"), live = params.get("live");
        if (![saved,live].every(v=>/^[a-f0-9]{40}$/.test(v))) return json({error:"Invalid revision."},400,cors);
        const prefix = `/repos/${gate.owner}/${gate.repo}`;
        const compared = await gh(env,prefix + "/compare/" + saved + "..." + live + "?per_page=1");
        if (compared.ok && ["ahead","identical"].includes((await compared.json()).status)) return json({state:"Live"},200,cors);
        if (params.get("host")==="cloudflare") {
          const checks=await gh(env,prefix + "/commits/" + saved + "/check-runs?check_name=Cloudflare%20Pages");
          if (!compared.ok || !checks.ok) return json({state:"Status unavailable"},200,cors);
          const check=(await checks.json()).check_runs?.[0];
          return json({state:check && ["failure","timed_out","action_required"].includes(check.conclusion) ? "Publish failed" : "Publishing"},200,cors);
        }
        const runs = await gh(env,prefix + "/actions/workflows/pages.yml/runs?head_sha=" + saved + "&per_page=1");
        const run = runs.ok && (await runs.json()).workflow_runs?.[0];
        const state = !compared.ok || !runs.ok ? "Status unavailable" : run && ["failure","timed_out","action_required"].includes(run.conclusion) ? "Publish failed" : compared.ok ? "Publishing" : "Status unavailable";
        return json({state},200,cors);
      }
      if (path === "/admin/login" && request.method === "POST") return await handleAdminLogin(request, env, cors);
      if (path === "/admin/health" && request.method === "GET") return await handleAdminHealth(request, env, cors);
      if (path === "/admin/upload" && request.method === "POST") return await handleAdminUpload(request, env, cors);
      if (path === "/admin/save-show" && request.method === "POST") return await handleAdminSaveShow(request, env, cors);
      if (path === "/admin/save-content" && request.method === "POST") return await handleAdminSaveContent(request, env, cors);
      if (path === "/admin/visibility" && request.method === "POST") return await handleAdminVisibility(request, env, cors);
      if (path === "/admin/issues" && request.method === "GET") return await handleAdminIssues(request, env, cors);
      if (path === "/admin/create-issue" && request.method === "POST") return await handleAdminCreateIssue(request, env, cors);

      return json({ ok: false, error: "Not found." }, 404, cors);
    } catch (err) {
      console.error("Unhandled error:", err && err.stack ? err.stack : err);
      return json({ ok: false, error: "Internal error." }, 500, cors);
    }
  },
};
