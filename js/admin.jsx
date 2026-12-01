// Incubator — staff admin page (#/admin), unlisted (not in the public nav).
//
// Lets gallery staff add / edit / hide shows and view open issue reports.
// All writes go to the Worker, which validates the shared password SERVER-SIDE
// and commits data/shows.json + images to the repo (the site redeploys on push).
// The password gating here is convenience only — the Worker is the real lock.
//
// Images are downscaled in the browser before upload (max 1600px, JPEG) so
// uploads stay small and uniform regardless of the original camera file.

const { useState: adState, useEffect: adEffect, useRef: adRef } = React;

const ADMIN_ENDPOINT = (window.REPORT_ISSUE_ENDPOINT || "").trim();
const ADMIN_PW_KEY = "inc_staff_session";
const AD_MAX_DIM = 1600;
const AD_JPEG_Q = 0.82;
const AD_MAX_RAW_BYTES = 25 * 1024 * 1024; // guard against reading absurd files
const AD_ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

// Build the human date string shown across the site from the ISO pickers, so
// staff never hand-type it. "2026-06-01"+"2026-06-30" -> "1 – 30 June 2026".
// Reuses monthName() from screens.jsx (shared global scope).
function adParseISO(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((iso || "").trim());
  return m ? { y: +m[1], mo: +m[2] - 1, d: +m[3], iso: m[0] } : null;
}
// "2026-09-20" -> "20 September 2026" (accepts a full ISO timestamp too).
function adFormatDay(iso) {
  const p = adParseISO(String(iso || "").slice(0, 10));
  return p ? p.d + " " + monthName(p.iso) + " " + p.y : String(iso);
}
function adFormatDates(startISO, endISO) {
  const one = (p) => adFormatDay(p.iso);
  const s = adParseISO(startISO), e = adParseISO(endISO);
  if (!s && !e) return "";
  if (!s) return one(e);
  if (!e) return one(s);
  if (s.y === e.y && s.mo === e.mo) return s.d + " – " + e.d + " " + monthName(e.iso) + " " + e.y;
  if (s.y === e.y) return s.d + " " + monthName(s.iso) + " – " + e.d + " " + monthName(e.iso) + " " + e.y;
  return one(s) + " – " + one(e);
}

// Downscale + re-encode an image file to a JPEG data URL.
function adResizeImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const scale = Math.min(1, AD_MAX_DIM / Math.max(img.naturalWidth,img.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1,Math.round(img.naturalWidth*scale));
        canvas.height = Math.max(1,Math.round(img.naturalHeight*scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("The browser could not prepare the photo.");
        ctx.drawImage(img,0,0,canvas.width,canvas.height);
        const result=canvas.toDataURL("image/jpeg",AD_JPEG_Q);
        if (!result.startsWith("data:image/jpeg;base64,")) throw new Error("The browser could not export the photo.");
        resolve(result);
      } catch (error) { reject(error); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read that image.")); };
    img.src = url;
  });
}

let pendingSignIn;
async function adAuthFetch(path, session, options = {}) {
  const send = (credential,body) => fetch(ADMIN_ENDPOINT + path, {...options,body,
    headers:{...(path === "/admin/login" ? {"X-Admin-Password":credential} : {Authorization:"Bearer " + credential}),...(options.headers || {})}});
  let body = options.body;
  let res = await send(session,body);
  if (res.status===401 && path!=="/admin/login" && !options.signal?.aborted) {
    if (!pendingSignIn) pendingSignIn = new Promise(resolve=>{
      window.dispatchEvent(new CustomEvent("inc-staff-signin",{detail:resolve}));
    }).finally(()=>{pendingSignIn=null;});
    const renewed = await pendingSignIn;
    if (!renewed || options.signal?.aborted) return res;
    session=renewed; res=await send(session,body);
  }
  // A confirmation applies only to the exact value reviewed. The Worker
  // checks it again inside its optimistic repository transaction.
  while (res.status===409 && body) {
    const issue=await res.clone().json().catch(()=>null);
    const input=JSON.parse(body);
    if (issue?.existingId && !input.show?.id) {
      if (!window.confirm("This exhibition already saved. Apply the revised draft to " + (issue.savedShow.title || issue.savedShow.artist) + "?")) return res;
      input.show.id=issue.existingId; input.baseShow=input.createBase?.show || issue.savedShow;
      input.baseShow={...input.baseShow,id:issue.existingId,artistId:issue.savedShow.artistId};
      input.baseBio=input.createBase?.artistBio ?? null;
    } else if (issue?.conflict) {
      const {field,current,desired} = issue.conflict;
      const display=v=>typeof v==="string" ? v : JSON.stringify(v,null,2);
      if (!window.confirm(field + " changed in another session.\n\nSaved value\n" + display(current) +
        "\n\nYour value\n" + display(desired) + "\n\nUse your value? Cancel keeps this draft open.")) return res;
      input.approved={...input.approved,[field]:current};
    } else return res;
    body=JSON.stringify(input); res=await send(session,body);
  }
  return res;
}

// Same rule as the Worker's safeHttpUrl (worker/worker.js, the trust boundary):
// a bare domain ("www.ft.com/…") gets https://, anything that isn't http(s)
// becomes "". Keep the two in step.
function adNormalizeUrl(v) {
  const s = String(v || "").trim();
  const candidate = /^https?:\/\//i.test(s) ? s
    : /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(s) ? "https://" + s : "";
  try { return new URL(candidate).hostname ? candidate : ""; } catch (_) { return ""; }
}

/* ---------- HEALTH BANNER --------------------------------------------------
   Asks the Worker whether it can still reach GitHub. The Worker commits every
   save with a fine-grained GitHub token that EXPIRES, and until now an expired
   token surfaced only as "Internal error." on save. Shown once signed in. */
function AdminHealth({ pw }) {
  const [msg, setMsg] = adState(null); // { kind: "warn" | "error", text }
  adEffect(() => {
    let alive = true;
    adAuthFetch("/admin/health", pw, { method: "GET" })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!alive) return;
        if (res.status === 404) {
          setMsg({ kind: "warn", text: "The Worker is out of date — run `npx wrangler deploy` in worker/ so saves report real errors and the GitHub token is checked here." });
          return;
        }
        if (!res.ok || !data?.github) { setMsg({kind:"error",text:"Staff connection unavailable. Sign in again if your session has expired."}); return; }
        const g = data.github;
        if (!g.ok) { setMsg({ kind: "error", text: "Saving is currently broken: " + (g.error || "the Worker cannot reach GitHub.") }); return; }
        if (g.tokenExpires) {
          const days = (new Date(g.tokenExpires).getTime() - Date.now()) / 86400000;
          if (days <= 21) {
            setMsg({ kind: "warn", text: "The Worker's GitHub token expires on " + adFormatDay(g.tokenExpires) + ". Renew it before then or saving will stop working (worker/README.md → “Rotate the GitHub token”)." });
          }
        }
      })
      .catch(() => { if (alive) setMsg({kind:"warn",text:"Could not check the publishing connection."}); });
    return () => { alive = false; };
  }, [pw]);
  if (!msg) return null;
  return <p className={"inc-admin__flash inc-admin__flash--" + msg.kind} role="alert">{msg.text}</p>;
}

/* ---------- LOGIN --------------------------------------------------------- */
function AdminLogin({ onAuthed }) {
  const [pw, setPw] = adState("");
  const [busy, setBusy] = adState(false);
  const [error, setError] = adState("");

  async function submit(e) {
    e.preventDefault();
    if (!pw) return;
    setBusy(true);
    setError("");
    try {
      const res = await adAuthFetch("/admin/login", pw, { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Sign-in failed.");
      if (!data.session || data.contract !== 2) throw new Error("The publishing backend is being updated. Try again shortly.");
      sessionStorage.setItem(ADMIN_PW_KEY, data.session);
      onAuthed(data.session);
    } catch (err) {
      setError(err.message || "Sign-in failed.");
      setBusy(false);
    }
  }

  return (
    <form className="inc-admin__login" onSubmit={submit}>
      <h2>Staff sign-in</h2>
      <p className="inc-admin__muted">Enter the gallery admin password to manage shows.</p>
      <input
        type="password"
        className="inc-report__input"
        placeholder="Admin password"
        value={pw}
        onChange={(e) => setPw(e.target.value)}
        autoFocus
      />
      {error ? <p className="inc-report__error">{error}</p> : null}
      <button type="submit" className="inc-report__btn" disabled={busy || !pw}>
        {busy ? "Checking…" : "Sign in"}
      </button>
    </form>
  );
}

/* ---------- IMAGE PICKER -------------------------------------------------- */
// Holds a list of { key, file?, path?, url } image entries. New picks carry a
// File (uploaded on save); existing ones carry an already-committed path.
const draftFiles = new Map();
function useStaffDraft(key, base) {
  const storageKey = "inc-draft:" + key;
  const [draft, setDraft] = adState(() => {
    try { const saved = JSON.parse(sessionStorage.getItem(storageKey)); if (saved) return saved; } catch {}
    return {id:crypto.randomUUID(), base, values:{}};
  });
  const latest = adRef(draft);
  function field(name, initial) {
    const read = state => Object.hasOwn(state.values,name) ? state.values[name] : typeof initial === "function" ? initial() : initial;
    return [read(draft), update => {
      const prev = latest.current;
      const value = typeof update === "function" ? update(read(prev)) : update;
      const next = {...prev,values:{...prev.values,[name]:value}};
      latest.current = next;
      setDraft(next);
      try { sessionStorage.setItem(storageKey,JSON.stringify(next, (k,v)=>k==="file" ? undefined : v)); } catch {}
    }];
  }
  function clear() {
    sessionStorage.removeItem(storageKey);
    for (const entries of Object.values(latest.current.values))
      if (Array.isArray(entries)) for (const entry of entries) if (entry?.fileName) draftFiles.delete(entry.key);
  }
  function persist(createBase) {
    if (createBase && !latest.current.createBase) latest.current={...latest.current,createBase};
    sessionStorage.setItem(storageKey,JSON.stringify(latest.current,(k,v)=>k==="file" ? undefined : v));
    return latest.current.createBase;
  }
  return {field,clear,persist,id:draft.id,base:draft.base};
}

function AdminThumbnail({item}) {
  const file = item.file || draftFiles.get(item.key);
  const [url,setUrl] = adState("");
  adEffect(() => {
    if (!file) return;
    const preview = URL.createObjectURL(file); setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  },[file]);
  if (!file && !item.path) return <span>Reselect {item.fileName}</span>;
  return <img src={url || (item.path ? assetUrl(item.path) : undefined)} alt="" />;
}

function AdminImagePicker({ label, multiple, items, onChange }) {
  const inputRef = adRef(null);
  const [err, setErr] = adState("");

  function add(files) {
    setErr("");
    const next = [];
    for (const file of files) {
      if (!AD_ALLOWED_MIME.has(file.type)) { setErr("Only PNG, JPEG, WEBP or GIF."); continue; }
      if (file.size > AD_MAX_RAW_BYTES) { setErr("That image is too large."); continue; }
      const key = crypto.randomUUID();
      if (!multiple) for (const old of items) draftFiles.delete(old.key);
      draftFiles.set(key,file);
      next.push({key,fileName:file.name,file});
    }
    if (!next.length) return;
    onChange(multiple ? [...items, ...next] : next.slice(0, 1));
    if (inputRef.current) inputRef.current.value = "";
  }

  function remove(key) {
    draftFiles.delete(key);
    onChange(items.filter((it) => it.key !== key));
  }

  return (
    <div className="inc-admin__images">
      <label className="inc-report__label">{label}</label>
      <div className="inc-admin__thumbs">
        {items.map((it) => (
          <div key={it.key} className="inc-admin__thumb">
            <AdminThumbnail item={it} />
            <button type="button" className="inc-report__preview-x" aria-label="Remove image" onClick={() => remove(it.key)}>
              <span aria-hidden="true">✕</span>
            </button>
          </div>
        ))}
        <button type="button" className="inc-admin__addimg" onClick={() => inputRef.current && inputRef.current.click()}>
          + Add
        </button>
      </div>
      {err ? <p className="inc-report__error">{err}</p> : null}
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple={multiple}
        hidden
        onChange={(e) => add(Array.from(e.target.files || []))}
      />
    </div>
  );
}

/* ---------- RICH TEXT EDITOR ---------------------------------------------
   A small WYSIWYG over a single contenteditable region. It emits only the
   canonical, whitelist-only HTML the public renderer understands (see the
   RichText helpers in components.jsx): block <p>/<blockquote> with optional
   attrib/byline/indent classes and inline <strong>/<em>/<br>. The editor never
   trusts its own DOM output — every change is passed through RichText.canonicalize
   before it reaches form state, and the Worker sanitises again on save. */

// The direct child blocks of the editor that intersect the current selection.
function rteSelectedBlocks(editor) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return [];
  const range = sel.getRangeAt(0);
  // Only consider a selection that actually sits inside this editor.
  if (!editor.contains(range.commonAncestorContainer)) return [];
  const kids = Array.from(editor.children);
  const hit = kids.filter((k) => range.intersectsNode(k));
  return hit.length ? hit : kids.slice(0, 1);
}
// Re-tag the selected block(s) — e.g. to <blockquote>, or <p class="attrib">.
function rteSetBlock(editor, tag, cls) {
  const blocks = rteSelectedBlocks(editor);
  let last = null;
  blocks.forEach((b) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    while (b.firstChild) el.appendChild(b.firstChild);
    if (!el.firstChild) el.appendChild(document.createElement("br"));
    b.replaceWith(el);
    last = el;
  });
  if (last) {
    const r = document.createRange();
    r.selectNodeContents(last);
    r.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }
}
function rteToggleIndent(editor) {
  rteSelectedBlocks(editor).forEach((b) => { if (b.tagName === "P") b.classList.toggle("indent"); });
}

function RichTextEditor({ value, onChange, roles, ariaLabel }) {
  const ref = adRef(null);
  const selection = adRef(null);
  // Initialise the contenteditable DOM once; thereafter it is uncontrolled so
  // the caret never jumps. Form state still holds the canonical string.
  adEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = value && value.trim() ? value : "<p><br></p>";
    // styleWithCSS off → Bold/Italic emit semantic <b>/<i> tags (which canonicalise
    // to <strong>/<em>) rather than <span style> that would be dropped.
    try { document.execCommand("styleWithCSS", false, false); } catch (e) {}
    try { document.execCommand("defaultParagraphSeparator", false, "p"); } catch (e) {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function emit() {
    if (ref.current) onChange(window.RichText.canonicalize(ref.current.innerHTML));
  }
  function withEditor(fn) {
    return () => { if (ref.current) { fn(ref.current); emit(); ref.current.focus(); } };
  }

  const Btn = ({ onDo, label, title }) => (
    <button
      type="button"
      className="inc-rte__btn"
      title={title}
      // mousedown+preventDefault keeps the text selection while the button is pressed
      aria-label={typeof label === "string" ? label + " " + title : title}
      onMouseDown={e => e.preventDefault()}
      onClick={() => {
        ref.current.focus();
        const sel = window.getSelection();
        if (selection.current && ref.current.contains(selection.current.commonAncestorContainer)) {
          sel.removeAllRanges(); sel.addRange(selection.current);
        }
        onDo();
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="inc-rte">
      <div className="inc-rte__bar" role="toolbar" aria-label="Formatting">
        <Btn title="Bold (⌘B)" label={<strong>B</strong>} onDo={() => { document.execCommand("bold"); emit(); }} />
        <Btn title="Italic (⌘I)" label={<em>I</em>} onDo={() => { document.execCommand("italic"); emit(); }} />
        <span className="inc-rte__sep" />
        <Btn title="Body paragraph" label="¶" onDo={withEditor((el) => rteSetBlock(el, "p", ""))} />
        {roles && <Btn title="Quotation block" label="“ ”" onDo={withEditor((el) => rteSetBlock(el, "blockquote", ""))} />}
        {roles && <Btn title="Attribution (credit under a quote)" label="— Attr" onDo={withEditor((el) => rteSetBlock(el, "p", "attrib"))} />}
        {roles && <Btn title="Byline / colophon" label="Byline" onDo={withEditor((el) => rteSetBlock(el, "p", "byline"))} />}
        <Btn title="Indent first line" label="→¶" onDo={withEditor((el) => rteToggleIndent(el))} />
      </div>
      <div
        ref={ref}
        className="inc-rte__area inc-prose"
        contentEditable role="textbox" aria-multiline="true"
        suppressContentEditableWarning
        aria-label={ariaLabel}
        onPaste={(e) => {
          e.preventDefault();
          const html = e.clipboardData.getData("text/html") || e.clipboardData.getData("text/plain")
            .split(/\r?\n/).map((line) => "<p>" + escapeHtml(line) + "</p>").join("");
          document.execCommand("insertHTML", false, window.RichText.canonicalize(html));
          emit();
        }}
        onInput={emit}
        onBlur={() => {
          const sel = window.getSelection();
          if (sel.rangeCount && ref.current.contains(sel.getRangeAt(0).commonAncestorContainer)) selection.current = sel.getRangeAt(0).cloneRange();
          emit();
        }}
      />
    </div>
  );
}

/* ---------- SHOW FORM (add / edit) ---------------------------------------- */
function AdminShowForm({ pw, existing, artists, onSaved, onCancel, onWorking }) {
  const draft = useStaffDraft("show:" + (existing?.id || "new"), {show:existing,bio:artists.find(a=>a.id===existing?.artistId)?.bio ?? null});
  const init = draft.base.show || {};
  const [isGroup, setIsGroup] = draft.field("isGroup", !!init.isGroup);
  const [artist, setArtist] = draft.field("artist", init.artist || "");
  const [title, setTitle] = draft.field("title", init.title || "");
  const [groupArtists, setGroupArtists] = draft.field("groupArtists", Array.isArray(init.groupArtists) ? init.groupArtists.join("\n") : "");
  const [startISO, setStartISO] = draft.field("startISO", init.startISO || "");
  const [endISO, setEndISO] = draft.field("endISO", init.endISO || "");
  // Free-text opening line ("Opening 9 September, 6–8pm"); shown on the home
  // page and the show page until the show opens.
  const [openingNote, setOpeningNote] = draft.field("openingNote", init.openingNote || "");
  // Press release & bio are edited as canonical rich-text HTML. Legacy shows
  // (paragraph arrays) are converted up front so existing content opens already
  // structured; the bio is prefilled from the loaded site data.
  const [pressRelease, setPressRelease] = draft.field("pressRelease", () => window.RichText.fromRelease(init.pressRelease));
  const [press, setPress] = draft.field("press", (init.press || []).map((it) => ({ pub: it.pub || "", title: it.title || "", href: it.href || "" })));
  const [artistBio, setArtistBio] = draft.field("artistBio", () => {
    if (init.isGroup) return "";
    const aid = init.artistId || slug(init.artist || "");
    const a = artists.find((x) => x.id === aid);
    return a && a.bio ? window.RichText.fromProse(a.bio) : "";
  });
  const [bioEdited, setBioEdited] = draft.field("bioEdited", false);
  const [hero, setHero] = draft.field("hero", init.heroImage ? [{ key: "hero", path: init.heroImage }] : []);
  const [installs, setInstalls] = draft.field("installs", 
    (init.installation || [])
      .filter((s) => isImageRef(s))
      .map((p, i) => ({ key: "ex" + i, path: p }))
  );
  const [busy, setBusy] = adState(false);
  adEffect(()=>{onWorking(busy);return ()=>onWorking(false);},[busy,onWorking]);
  const [status, setStatus] = adState("");
  const [error, setError] = adState("");

  const showId = slug(init.id || "") || slug(isGroup ? title : artist + " " + title);

  // Paths of images already committed during this form session, by entry key,
  // so a save that fails after uploading (and is retried) doesn't upload the
  // same file twice.
  async function uploadEntry(entry) {
    if (entry.path) return entry.path;
    setStatus("Optimising & uploading images…");
    return adUploadContentImage(pw,entry,showId);
  }

  async function submit(e) {
    e.preventDefault();
    // Group shows have no single artist: the exhibition title names the show and
    // the participant list carries the artists. Solo shows keep the artist field.
    const showArtist = isGroup ? title.trim() : artist.trim();
    // A solo show may be announced before it has a title (date-holder shows,
    // #125) — only the artist is required. A group show is named by its title.
    if (isGroup ? !title.trim() : !artist.trim()) {
      setError(isGroup ? "Exhibition title is required." : "Artist is required.");
      return;
    }
    if (startISO && endISO && endISO < startISO) {
      setError("The end date is before the start date.");
      return;
    }
    const articles = press.map((it) => ({
      pub: it.pub.trim(), title: it.title.trim(), href: adNormalizeUrl(it.href), rawHref: it.href.trim(),
    })).filter((it) => it.pub || it.title || it.rawHref);
    if (articles.some((it) => !it.title || !it.href)) {
      setError("Every press article needs a title and a valid web link (https://…).");
      return;
    }
    setBusy(true);
    setError("");
    setStatus("");
    try {
      draft.persist();
      const heroPath = hero.length ? await uploadEntry(hero[0]) : "";
      const installation = [];
      for (const it of installs) installation.push(await uploadEntry(it));

      setStatus("Saving…");
      const show = {
        id: init.id || undefined,
        isGroup,
        artist: showArtist,
        title: title.trim(),
        groupArtists: isGroup ? groupArtists.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) : [],
        dates: adFormatDates(startISO, endISO) || ((!init.startISO && !init.endISO) ? init.dates || "" : ""),
        startISO: startISO.trim(),
        endISO: endISO.trim(),
        openingNote: openingNote.trim(),
        pressRelease,
        press: articles.map(({ pub, title, href }) => ({ pub, title, href })),
        heroImage: heroPath,
        installation,
      };
      const createBase = !init.id ? draft.persist({show,artistBio:bioEdited ? artistBio : undefined}) : undefined;
      const res = await adAuthFetch("/admin/save-show", pw, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({show,createBase, requestId:draft.id, baseShow:init.id ? init : undefined, ...(bioEdited ? {artistBio,baseBio:draft.base.bio} : {})}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Save failed.");

      // A legacy Worker may omit press in its response after committing the
      // show. Retrying this form would create a second exhibition.
      draft.clear();
      onSaved(!Array.isArray(data.press) && articles.length
        ? "The show was saved. Check its press links in Edit before making further changes."
        : "Show saved.", data);
    } catch (err) {
      setError(err.message || "Save failed.");
      setBusy(false);
      setStatus("");
    }
  }

  return (
    <form className="inc-admin__form" onSubmit={submit}><fieldset className="inc-admin__fields" disabled={busy}>
      <label className="inc-admin__check"><input type="checkbox" checked={isGroup} onChange={(e) => setIsGroup(e.target.checked)} /> Group show (multiple artists)</label>

      <div className="inc-admin__formgrid">
        {!isGroup && <label>Artist *<input className="inc-report__input" value={artist} onChange={(e) => setArtist(e.target.value)} required /></label>}
        <label>{isGroup ? "Exhibition title *" : "Exhibition title"}<input className="inc-report__input" value={title} onChange={(e) => setTitle(e.target.value)} required={isGroup} /></label>
        <label>Start date<input type="date" className="inc-report__input" value={startISO} onChange={(e) => setStartISO(e.target.value)} /></label>
        <label>End date<input type="date" className="inc-report__input" value={endISO} onChange={(e) => setEndISO(e.target.value)} /></label>
        <label>Opening note (optional)<input className="inc-report__input" value={openingNote} onChange={(e) => setOpeningNote(e.target.value)} placeholder="e.g. Opening 9 September, 6–8pm" /></label>
      </div>

      {isGroup && (
        <>
          <label htmlFor="staff-groupArtists" className="inc-report__label">Participating artists</label>
          <textarea className="inc-report__textarea" rows={5} id="staff-groupArtists" value={groupArtists} onChange={(e) => setGroupArtists(e.target.value)} placeholder="One name per line (or comma-separated)." />
        </>
      )}

      <AdminImagePicker label="Hero image (poster)" multiple={false} items={hero} onChange={setHero} />
      <AdminImagePicker label="Installation views" multiple={true} items={installs} onChange={setInstalls} />

      <label className="inc-report__label">Press release</label>
      <p className="inc-admin__hint">Text size is the same for every exhibition. Pasted fonts and sizes are removed. Use ¶ for body text, and Attribution only for a credit under a quote. Enter starts a new paragraph.</p>
      <RichTextEditor value={pressRelease} onChange={setPressRelease} roles={true} ariaLabel="Press release" />

      <fieldset className="inc-admin__press">
        <legend>Exhibition press</legend>
        <p className="inc-admin__hint">Articles added here appear on this exhibition and its artists’ pages. Use the Press tab for gallery-wide coverage.</p>
        {press.length === 0 && <p className="inc-admin__muted">No articles yet.</p>}
        {press.map((it, i) => (
          <div key={i} className="inc-admin__formgrid">
            {[ ["pub", "Publication"], ["title", "Article title"], ["href", "Article link"] ].map(([key, label]) => (
              <label key={key}>{label}<input className="inc-report__input" value={it[key] || ""}
                placeholder={key === "href" ? "https://…" : undefined}
                onChange={(e) => setPress((items) => items.map((item, n) => n === i ? { ...item, [key]: e.target.value } : item))} /></label>
            ))}
            <button type="button" className="inc-admin__btn-ghost" onClick={() => setPress((items) => items.filter((_, n) => n !== i))}>Remove article</button>
          </div>
        ))}
        <button type="button" className="inc-admin__btn-ghost" onClick={() => setPress((items) => [...items, { pub: "", title: "", href: "" }])}>+ Add press article</button>
      </fieldset>

      {!isGroup && (
        <>
          <label className="inc-report__label">Artist bio (optional)</label>
          <RichTextEditor value={artistBio} onChange={(value) => { setArtistBio(value); setBioEdited(true); }} roles={false} ariaLabel="Artist bio" />
        </>
      )}

      {error ? <p className="inc-report__error">{error}</p> : null}
      {status ? <p className="inc-admin__muted">{status}</p> : null}

      <div className="inc-admin__actions">
        <button type="submit" className="inc-report__btn" disabled={busy}>{busy ? "Working…" : existing ? "Save changes" : "Add show"}</button>
        <button type="button" className="inc-admin__btn-ghost" onClick={() => { if (window.confirm("Discard this exhibition draft?")) { draft.clear(); onCancel(); } }} disabled={busy}>Cancel</button>
      </div>
    </fieldset></form>
  );
}

/* ---------- SHOWS LIST ---------------------------------------------------- */
function AdminShows({ pw, shows, onEdit, onToggle }) {
  const [busyId, setBusyId] = adState("");
  const [error, setError] = adState("");

  async function toggle(show) {
    setBusyId(show.id);
    setError("");
    try {
      const res = await adAuthFetch("/admin/visibility", pw, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: show.id, hidden: !show.hidden }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Update failed.");
      onToggle(show.id, !show.hidden, data);
    } catch (err) {
      setError(err.message || "Update failed.");
    } finally {
      setBusyId("");
    }
  }

  return (
    <div className="inc-admin__shows">
      <p className="inc-admin__hint">Hide unlists a show. Previously shared image links can still open.</p>
      {error ? <p className="inc-report__error">{error}</p> : null}
      <ul className="inc-admin__list">
        {shows.map((s) => (
          <li key={s.id} className={"inc-admin__row" + (s.hidden ? " is-hidden" : "")}>
            <span className="inc-admin__row-main">
              <span className="inc-admin__row-title">{s.isGroup ? <em>{s.title || s.artist}</em> : s.title ? <>{s.artist ? s.artist + " — " : ""}<em>{s.title}</em></> : (s.artist || "")}</span>
              <span className="inc-admin__row-dates">{s.dates}{s.hidden ? " · hidden" : ""}</span>
            </span>
            <span className="inc-admin__row-actions">
              <button type="button" className="inc-admin__btn-ghost" onClick={() => onEdit(s)}>Edit</button>
              <button type="button" className="inc-admin__btn-ghost" title="Unlisting removes the exhibition from the website. Previously published files and repository history remain public." disabled={busyId === s.id} onClick={() => toggle(s)}>
                {busyId === s.id ? "…" : s.hidden ? "Unhide" : "Hide"}
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------- ISSUES -------------------------------------------------------- */
function AdminIssues({ pw }) {
  const [state, setState] = adState("loading"); // loading | ready | error
  const [issues, setIssues] = adState([]);
  const [error, setError] = adState("");

  // New-issue composer. Creates a labelled GitHub issue via the password-gated
  // /admin/create-issue Worker route — same admin-password gate as every other
  // write in this panel. (Requires the Worker to be deployed with that route.)
  const [creating, setCreating] = adState(false);
  const [title, setTitle] = adState("");
  const [body, setBody] = adState("");
  const [busy, setBusy] = adState(false);
  const [formError, setFormError] = adState("");

  function load() {
    // Keep the current list visible while refreshing (e.g. after creating an
    // issue) — only show the placeholder on the first load or an error retry.
    setState((s) => (s === "ready" ? s : "loading"));
    adAuthFetch("/admin/issues", pw, { method: "GET" })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Could not load issues.");
        setIssues(data.issues);
        setState("ready");
      })
      .catch((err) => { setError(err.message); setState("error"); });
  }

  adEffect(() => { load(); }, []);

  async function createIssue(e) {
    e.preventDefault();
    const t = title.trim(), b = body.trim();
    if (!t || !b) { setFormError("Title and description are required."); return; }
    setBusy(true);
    setFormError("");
    try {
      const res = await adAuthFetch("/admin/create-issue", pw, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: t, body: b }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Could not create issue.");
      setTitle("");
      setBody("");
      setCreating(false);
      load(); // pull the freshly created issue into the list
    } catch (err) {
      setFormError(err.message || "Could not create issue.");
    } finally {
      setBusy(false);
    }
  }

  let list;
  if (state === "loading") {
    list = <p className="inc-admin__muted">Loading reported issues…</p>;
  } else if (state === "error") {
    list = <p className="inc-report__error">{error}</p>;
  } else if (!issues.length) {
    list = <p className="inc-admin__muted">No open issue reports. 🎉</p>;
  } else {
    list = (
      <ul className="inc-admin__list">
        {issues.map((it) => (
          <li key={it.number} className="inc-admin__row">
            <span className="inc-admin__row-main">
              <span className="inc-admin__row-title">#{it.number} — {it.title}</span>
              <span className="inc-admin__row-dates">{(it.createdAt || "").slice(0, 10)}{it.comments ? " · " + it.comments + " comment" + (it.comments === 1 ? "" : "s") : ""}</span>
            </span>
            <span className="inc-admin__row-actions">
              <a className="inc-admin__btn-ghost" href={it.url} target="_blank" rel="noopener">Open ↗</a>
            </span>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <>
      <div className="inc-admin__bar">
        {creating ? (
          <form className="inc-admin__form" onSubmit={createIssue}>
            <label>Title<input className="inc-report__input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Short summary" maxLength={200} required /></label>
            <label>Description<textarea className="inc-report__textarea" rows={5} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What needs doing, and on which page…" required /></label>
            {formError ? <p className="inc-report__error">{formError}</p> : null}
            <div className="inc-admin__actions">
              <button type="submit" className="inc-report__btn" disabled={busy}>{busy ? "Creating…" : "Create issue"}</button>
              <button type="button" className="inc-admin__btn-ghost" onClick={() => { setCreating(false); setFormError(""); setTitle(""); setBody(""); }}>Cancel</button>
            </div>
          </form>
        ) : (
          <button type="button" className="inc-report__btn" onClick={() => setCreating(true)}>+ New issue</button>
        )}
      </div>

      {list}
    </>
  );
}

/* ---------- PAGE-CONTENT FORMS (About / Contact / Press) ------------------ */
// Upload one picked image entry (reuses the show-image flow). Returns its path,
// or the already-committed path when the entry wasn't re-picked.
const stagedImages = new WeakMap();
async function adUploadContentImage(pw, entry, dir) {
  if (!entry) return "";
  if (entry.path) return entry.path;
  const file = entry.file || draftFiles.get(entry.key);
  if (!file) throw new Error("Remove and reselect " + entry.fileName + " before saving.");
  if (stagedImages.has(file)) return stagedImages.get(file);
  const dataUrl = await adResizeImage(file);
  const res = await adAuthFetch("/admin/upload", pw, {method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({stage:true,image:dataUrl,name:file.name,showId:dir})});
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || "Image upload failed.");
  stagedImages.set(file,data.path);
  return data.path;
}

/* ABOUT --------------------------------------------------------------------- */
function AdminAboutForm({ pw, site, onSaved, onWorking }) {
  const draft = useStaffDraft("about",site.about ?? null);
  const fallback = (typeof DEFAULT_ABOUT !== "undefined" && DEFAULT_ABOUT) || { paragraphs: [], image: "", team: [] };
  const init = draft.base || fallback;
  const [paragraphs, setParagraphs] = draft.field("paragraphs", Array.isArray(init.paragraphs) ? init.paragraphs.join("\n\n") : "");
  const [image, setImage] = draft.field("image", init.image ? [{ key: "about", path: init.image }] : []);
  const [team, setTeam] = draft.field("team", Array.isArray(init.team) && init.team.length ? init.team.map((m) => ({ ...m })) : [{ name: "", role: "" }]);
  const [busy, setBusy] = adState(false);
  adEffect(()=>{onWorking(busy);return ()=>onWorking(false);},[busy,onWorking]);
  const [status, setStatus] = adState("");
  const [error, setError] = adState("");

  function setMember(i, key, val) { setTeam((t) => t.map((m, j) => (j === i ? { ...m, [key]: val } : m))); }
  function addMember() { setTeam((t) => [...t, { name: "", role: "" }]); }
  function removeMember(i) { setTeam((t) => t.filter((_, j) => j !== i)); }

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError(""); setStatus("");
    try {
      if (image.length && image[0].file) setStatus("Optimising & uploading image…");
      const imagePath = image.length ? await adUploadContentImage(pw, image[0], "about") : "";
      setStatus("Saving…");
      const about = {
        paragraphs: paragraphs.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean),
        image: imagePath,
        team: team.map((m) => ({ name: m.name.trim(), role: m.role.trim() })).filter((m) => m.name || m.role),
      };
      const res = await adAuthFetch("/admin/save-content", pw, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({about,base:{about:draft.base}}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Save failed.");
      draft.clear();
      onSaved(data);
    } catch (err) {
      setError(err.message || "Save failed.");
    } finally {
      setBusy(false); setStatus("");
    }
  }

  return (
    <form className="inc-admin__form" onSubmit={submit}><fieldset className="inc-admin__fields" disabled={busy}>
      <label htmlFor="staff-paragraphs" className="inc-report__label">Intro paragraphs</label>
      <p className="inc-admin__hint">One paragraph per block, separated by a blank line. Wrap text in <strong>**double asterisks**</strong> for <strong>bold</strong> and <em>*single asterisks*</em> for <em>italic</em> (e.g. italic show titles).</p>
      <textarea className="inc-report__textarea" rows={8} id="staff-paragraphs" value={paragraphs} onChange={(e) => setParagraphs(e.target.value)} placeholder="One paragraph per block, separated by a blank line.  Use **bold** and *italic*." />

      <AdminImagePicker label="Gallery photo" multiple={false} items={image} onChange={setImage} />

      <label className="inc-report__label">Team</label>
      {team.map((m, i) => (
        <div key={i} className="inc-admin__formgrid" style={{ alignItems: "end" }}>
          <label>Name<input className="inc-report__input" value={m.name} onChange={(e) => setMember(i, "name", e.target.value)} /></label>
          <label>Role<input className="inc-report__input" value={m.role} onChange={(e) => setMember(i, "role", e.target.value)} /></label>
          <button type="button" className="inc-admin__btn-ghost" onClick={() => removeMember(i)}>Remove</button>
        </div>
      ))}
      <div><button type="button" className="inc-admin__btn-ghost" onClick={addMember}>+ Add person</button></div>

      {error ? <p className="inc-report__error">{error}</p> : null}
      {status ? <p className="inc-admin__muted">{status}</p> : null}
      <div className="inc-admin__actions">
        <button type="submit" className="inc-report__btn" disabled={busy}>{busy ? "Working…" : "Save About page"}</button>
      </div>
    </fieldset></form>
  );
}

/* CONTACT ------------------------------------------------------------------- */
function AdminContactForm({ pw, site, onSaved, onWorking }) {
  const draft = useStaffDraft("contact",site.contact ?? null);
  const fallback = (typeof DEFAULT_CONTACT !== "undefined" && DEFAULT_CONTACT) || {};
  const init = { ...fallback, ...(site.contact || {}) };
  const [f, setF] = draft.field("f", {
    addressLines: (init.addressLines || []).join("\n"),
    hours: (init.hours || []).join("\n"),
    enquiriesEmail: init.enquiriesEmail || "",
    pressEmail: init.pressEmail || "",
    internshipText: init.internshipText || "",
    instagramUrl: init.instagramUrl || "",
    instagramHandle: init.instagramHandle || "",
    mailingListUrl: init.mailingListUrl || "",
    mapQuery: init.mapQuery || "",
    mapCaption: init.mapCaption || "",
  });
  const [busy, setBusy] = adState(false);
  adEffect(()=>{onWorking(busy);return ()=>onWorking(false);},[busy,onWorking]);
  const [error, setError] = adState("");
  const set = (k) => (e) => setF((prev) => ({ ...prev, [k]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      if ([f.instagramUrl,f.mailingListUrl].some(v=>v.trim() && !adNormalizeUrl(v))) throw new Error("Enter a valid web link before saving.");
      const splitLines = (s) => s.split(/\n+/).map((x) => x.trim()).filter(Boolean);
      const contact = {
        ...f,
        addressLines: splitLines(f.addressLines),
        hours: splitLines(f.hours),
        instagramUrl: adNormalizeUrl(f.instagramUrl),
        mailingListUrl: adNormalizeUrl(f.mailingListUrl),
      };
      const res = await adAuthFetch("/admin/save-content", pw, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({contact,base:{contact:draft.base}}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Save failed.");
      draft.clear();
      onSaved(data);
    } catch (err) {
      setError(err.message || "Save failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="inc-admin__form" onSubmit={submit}><fieldset className="inc-admin__fields" disabled={busy}>
      <label htmlFor="staff-f-addressLines" className="inc-report__label">Address (one line per row)</label>
      <textarea className="inc-report__textarea" rows={3} id="staff-f-addressLines" value={f.addressLines} onChange={set("addressLines")} />

      <label htmlFor="staff-f-hours" className="inc-report__label">Opening hours (one line per row)</label>
      <textarea className="inc-report__textarea" rows={3} id="staff-f-hours" value={f.hours} onChange={set("hours")} />

      <div className="inc-admin__formgrid">
        <label>General enquiries email<input className="inc-report__input" value={f.enquiriesEmail} onChange={set("enquiriesEmail")} /></label>
        <label>Press enquiries email<input className="inc-report__input" value={f.pressEmail} onChange={set("pressEmail")} /></label>
        <label>Instagram handle<input className="inc-report__input" value={f.instagramHandle} onChange={set("instagramHandle")} placeholder="@…" /></label>
        <label>Instagram link<input className="inc-report__input" value={f.instagramUrl} onChange={set("instagramUrl")} placeholder="https://…" /></label>
        <label>Mailing-list link<input className="inc-report__input" value={f.mailingListUrl} onChange={set("mailingListUrl")} placeholder="https://…" /></label>
        <label>Map search location<input className="inc-report__input" value={f.mapQuery} onChange={set("mapQuery")} placeholder="Address for Google Maps" /></label>
      </div>

      <label htmlFor="staff-f-internshipText" className="inc-report__label">Internship / submissions note</label>
      <textarea className="inc-report__textarea" rows={3} id="staff-f-internshipText" value={f.internshipText} onChange={set("internshipText")} />

      <label htmlFor="staff-f-mapCaption" className="inc-report__label">Map caption</label>
      <input className="inc-report__input" id="staff-f-mapCaption" value={f.mapCaption} onChange={set("mapCaption")} placeholder="e.g. Nearest tube — Baker Street…" />

      {error ? <p className="inc-report__error">{error}</p> : null}
      <div className="inc-admin__actions">
        <button type="submit" className="inc-report__btn" disabled={busy}>{busy ? "Working…" : "Save Contact page"}</button>
      </div>
    </fieldset></form>
  );
}

/* PRESS --------------------------------------------------------------------- */
function AdminPressForm({ pw, site, onSaved, onWorking }) {
  const draft = useStaffDraft("press",site.press ?? null);
  const init = Array.isArray(draft.base) ? draft.base : [];
  const [groups, setGroups] = draft.field("groups", 
    init.length
      ? init.map((g) => ({ year: String(g.year || ""), items: (g.items || []).map((it) => ({ pub: it.pub || "", title: it.title || "", href: it.href || "" })) }))
      : []
  );
  const [busy, setBusy] = adState(false);
  adEffect(()=>{onWorking(busy);return ()=>onWorking(false);},[busy,onWorking]);
  const [error, setError] = adState("");

  const mutate = (fn) => setGroups((gs) => fn(gs.map((g) => ({ ...g, items: g.items.map((it) => ({ ...it })) }))));
  function addYear() { mutate((gs) => [...gs, { year: "", items: [{ pub: "", title: "", href: "" }] }]); }
  function removeYear(gi) { mutate((gs) => gs.filter((_, i) => i !== gi)); }
  function setYear(gi, val) { mutate((gs) => { gs[gi].year = val; return gs; }); }
  function addItem(gi) { mutate((gs) => { gs[gi].items.push({ pub: "", title: "", href: "" }); return gs; }); }
  function removeItem(gi, ii) { mutate((gs) => { gs[gi].items = gs[gi].items.filter((_, j) => j !== ii); return gs; }); }
  function setItem(gi, ii, key, val) { mutate((gs) => { gs[gi].items[ii][key] = val; return gs; }); }

  async function submit(e) {
    e.preventDefault();
    setError("");
    // Validate before saving instead of silently dropping: a group with a
    // missing/malformed year, or an article with no title, used to vanish on
    // save with no explanation.
    const press = [];
    for (const g of groups) {
      const items = g.items
        .map((it) => ({ pub: it.pub.trim(), title: it.title.trim(), href: adNormalizeUrl(it.href), rawHref: it.href.trim() }))
        .filter((it) => it.title || it.pub || it.rawHref);
      if (!items.length) continue; // an empty year block is simply ignored
      const year = /^\d{4}$/.test(g.year.trim()) ? parseInt(g.year, 10) : 0;
      if (!year) { setError("Every year needs a four-digit year (e.g. 2026)."); return; }
      const untitled = items.find((it) => !it.title);
      if (untitled) { setError("Every article in " + year + " needs a title."); return; }
      const badLink = items.find((it) => it.rawHref && !it.href);
      if (badLink) { setError("“" + badLink.rawHref + "” doesn’t look like a web address (it should start with https://)."); return; }
      press.push({ year, items: items.map(({ pub, title, href }) => ({ pub, title, href })) });
    }
    setBusy(true);
    try {
      const res = await adAuthFetch("/admin/save-content", pw, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({press,base:{press:draft.base}}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || "Save failed.");
      draft.clear();
      onSaved(data);
    } catch (err) {
      setError(err.message || "Save failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="inc-admin__form" onSubmit={submit}><fieldset className="inc-admin__fields" disabled={busy}>
      {groups.length === 0 && <p className="inc-admin__muted">No press items yet. Add a year to begin.</p>}
      {groups.map((g, gi) => (
        <div key={gi} className="inc-admin__pressyear" style={{ borderTop: "1px solid var(--line, #ddd)", paddingTop: "var(--s-4)", marginTop: "var(--s-4)" }}>
          <div className="inc-admin__formgrid" style={{ alignItems: "end" }}>
            <label>Year<input className="inc-report__input" value={g.year} onChange={(e) => setYear(gi, e.target.value)} placeholder="2026" inputMode="numeric" maxLength={4} /></label>
            <button type="button" className="inc-admin__btn-ghost" onClick={() => removeYear(gi)}>Remove year</button>
          </div>
          {g.items.map((it, ii) => (
            <div key={ii} className="inc-admin__formgrid" style={{ alignItems: "end" }}>
              <label>Publication<input className="inc-report__input" value={it.pub} onChange={(e) => setItem(gi, ii, "pub", e.target.value)} /></label>
              <label>Title<input className="inc-report__input" value={it.title} onChange={(e) => setItem(gi, ii, "title", e.target.value)} /></label>
              <label>Link<input className="inc-report__input" value={it.href} onChange={(e) => setItem(gi, ii, "href", e.target.value)} placeholder="https://…" /></label>
              <button type="button" className="inc-admin__btn-ghost" onClick={() => removeItem(gi, ii)}>Remove</button>
            </div>
          ))}
          <div><button type="button" className="inc-admin__btn-ghost" onClick={() => addItem(gi)}>+ Add article</button></div>
        </div>
      ))}
      <div style={{ marginTop: "var(--s-4)" }}><button type="button" className="inc-report__btn" onClick={addYear}>+ Add year</button></div>

      {error ? <p className="inc-report__error">{error}</p> : null}
      <div className="inc-admin__actions">
        <button type="submit" className="inc-report__btn" disabled={busy}>{busy ? "Working…" : "Save Press page"}</button>
      </div>
    </fieldset></form>
  );
}

/* ---------- SCREEN -------------------------------------------------------- */
function AdminScreen() {
  const [pw, setPw] = adState("");
  const [renew,setRenew] = adState(null);
  adEffect(()=>{
    const expired = event=>setRenew(()=>event.detail);
    window.addEventListener("inc-staff-signin",expired);
    return ()=>window.removeEventListener("inc-staff-signin",expired);
  },[]);
  adEffect(() => { sessionStorage.removeItem("inc_admin_pw");setPw(sessionStorage.getItem(ADMIN_PW_KEY) || ""); }, []);
  const authed = !!pw;
  if (!ADMIN_ENDPOINT) {
    return (
      <main className="inc-main"><div className="container inc-admin">
        <h1>Admin</h1>
        <p className="inc-report__error">No Worker endpoint configured. Set <code>window.REPORT_ISSUE_ENDPOINT</code> in index.html.</p>
      </div></main>
    );
  }

  if (!authed) {
    return (
      <main className="inc-main"><div className="container inc-admin">
        <header className="inc-pagehead"><h1>Admin</h1></header>
        <AdminLogin onAuthed={(p) => setPw(p)} />
      </div></main>
    );
  }

  function signOut() {
    sessionStorage.removeItem(ADMIN_PW_KEY);
    for (const key of Object.keys(sessionStorage)) if (key.startsWith("inc-draft:") || key==="inc-receipt") sessionStorage.removeItem(key);
    draftFiles.clear();
    setPw("");
  }

  return <>{renew && <div className="container inc-admin" role="region" aria-label="Renew staff session">
    <p>Your session expired. Sign in to continue with this draft.</p>
    <AdminLogin onAuthed={next=>{setPw(next);setRenew(null);renew(next);}}/>
    <button type="button" onClick={()=>{setRenew(null);renew(null);}}>Keep draft and cancel this request</button>
  </div>}<AdminWorkspace pw={pw} signOut={signOut} /></>;
}

function AdminPublication({pw,commit}) {
  const [state,setState] = adState("Publishing");
  adEffect(()=>{
    if (!commit) return;
    let stopped=false, timer;
    async function check() {
      let next="Status unavailable";
      try {
        const live = await fetch("/build-info.json", {cache:"no-store"}).then(r=>r.json());
        if (live.commit === commit) next="Live";
        else if (live.commit) {
          const response = await adAuthFetch("/admin/publication?saved=" + commit + "&live=" + live.commit + "&host=" + (live.host || "github"),pw);
          if (response.ok) next=(await response.json()).state;
        } else next="Publishing";
      } catch {}
      if (!stopped) { setState(next); if (next!=="Live") timer=setTimeout(check,20000); }
    }
    check(); return ()=>{stopped=true;clearTimeout(timer);};
  },[pw,commit]);
  return <a href={"https://github.com/no-ahb/incubator-site/actions/workflows/pages.yml?query=" + encodeURIComponent("branch:main " + (commit || ""))} target="_blank" rel="noopener">{commit ? state : "Publishing status"}</a>;
}

function AdminWorkspace({ pw, signOut }) {
  const [tab, setTab] = adState("shows");
  const [editing, setEditing] = adState(null);
  const [site, setSite] = adState(null);
  const [loadError, setLoadError] = adState("");
  const [revision, setRevision] = adState(0);
  const [formVersion,setFormVersion] = adState(0);
  const [flash, setFlash] = adState("");
  const [receipt,setReceipt] = adState(()=>sessionStorage.getItem("inc-receipt") || "");
  const [working,onWorking] = adState(false);

  adEffect(() => {
    const controller = new AbortController();
    async function loadSavedContent() {
      const res = await adAuthFetch("/admin/content",pw,{method:"GET",cache:"no-store",signal:controller.signal});
      if (!res.ok) throw new Error(res.status === 404 ? "The staff backend needs updating." : "The backend returned " + res.status + ".");
      const {site:saved} = await res.json();
      if (!Array.isArray(saved.exhibitions) || !Array.isArray(saved.artists)) throw new Error("Unexpected content format.");
      if (!controller.signal.aborted) setSite(saved);
    }
    loadSavedContent().catch(err => {
      if (!controller.signal.aborted) setLoadError("Could not load the latest saved content. " + err.message);
    });
    return () => controller.abort();
  }, [revision,pw]);

  function refresh() {
    setLoadError("");
    setRevision(n => n + 1);
  }

  function startAdd() { setEditing(null); setTab("form"); }
  function startEdit(show) { setEditing(show); setTab("form"); }

  function acknowledge(result) {
    if (result?.commit) sessionStorage.setItem("inc-receipt", result.commit);
    else sessionStorage.removeItem("inc-receipt");
    setReceipt(result?.commit || "");
    setLoadError("");
    if (result?.site) setSite(result.site); else refresh();
  }
  function afterSave(message,result) {
    setEditing(null); setTab("shows"); setFlash(message); acknowledge(result);
  }
  function afterToggle(id,hidden,result) {
    afterSave(hidden ? "Exhibition unlisted." : "Exhibition listed.",result);
  }
  function afterContentSave(result) {
    setFlash("Saved."); acknowledge(result); setFormVersion(n=>n+1);
  }

  return (
    <main className="inc-main">
      <div className="container inc-admin">
        <header className="inc-admin__head">
          <h1>Admin</h1>
          <button type="button" className="inc-admin__btn-ghost" disabled={working} onClick={signOut}>Sign out</button>
        </header>

        <AdminHealth pw={pw} />
        {(flash || receipt) && <p className="inc-admin__flash" role="status">{flash || "Last save."} <AdminPublication key={receipt} pw={pw} commit={receipt}/></p>}
        {loadError ? <p role="alert">{loadError} <button type="button" onClick={refresh}>Retry loading</button></p>
          : !site && <p role="status">Loading saved content…</p>}

        <nav className="inc-admin__tabs" aria-label="Admin sections">
          <button disabled={!site || working} className={tab === "shows" ? "is-active" : ""} onClick={() => { setTab("shows"); setEditing(null); }}>Shows</button>
          <button disabled={!site || working} className={tab === "form" ? "is-active" : ""} onClick={() => { if (tab !== "form") startAdd(); }}>{editing ? "Edit show" : "Add show"}</button>
          <button disabled={!site || working} className={tab === "about" ? "is-active" : ""} onClick={() => { setTab("about"); setEditing(null); }}>About</button>
          <button disabled={!site || working} className={tab === "contact" ? "is-active" : ""} onClick={() => { setTab("contact"); setEditing(null); }}>Contact</button>
          <button disabled={!site || working} className={tab === "press" ? "is-active" : ""} onClick={() => { setTab("press"); setEditing(null); }}>Press</button>
          <button className={tab === "issues" ? "is-active" : ""} disabled={working} onClick={() => setTab("issues")}>Issues</button>
        </nav>

        {site && tab === "shows" && (
          <>
            <div className="inc-admin__bar">
              <button type="button" className="inc-report__btn" onClick={startAdd}>+ Add show</button>
            </div>
            <AdminShows pw={pw} shows={site.exhibitions} onEdit={startEdit} onToggle={afterToggle} />
          </>
        )}

        {site && tab === "form" && (
          <AdminShowForm
            key={editing ? editing.id : "new"}
            pw={pw}
            existing={editing}
            artists={site.artists}
            onWorking={onWorking} onSaved={afterSave}
            onCancel={() => { setTab("shows"); setEditing(null); }}
          />
        )}

        {site && tab === "about" && <AdminAboutForm pw={pw} key={formVersion} site={site} onWorking={onWorking} onSaved={afterContentSave} />}
        {site && tab === "contact" && <AdminContactForm pw={pw} key={formVersion} site={site} onWorking={onWorking} onSaved={afterContentSave} />}
        {site && tab === "press" && <AdminPressForm pw={pw} key={formVersion} site={site} onWorking={onWorking} onSaved={afterContentSave} />}

        {tab === "issues" && <AdminIssues pw={pw} />}
      </div>
    </main>
  );
}

Object.assign(window, { AdminScreen });
