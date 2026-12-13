/* Better-YT browser app. Plain JavaScript, no build step.
 * Elements are made with h(); text is always set as text, never as HTML. */
(() => {
  "use strict";

  // ---------- helpers ----------
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === "class") el.className = v;
      else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, v);
    }
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const PATHS = {
    menu: "M4 6h16M4 12h16M4 18h16",
    home: "M3 11l9-8 9 8v10h-6v-6H9v6H3z",
    subs: "M4 9h16v11H4zM7 5h10M10 13l5 2.5-5 2.5z",
    later: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
    liked: "M7 11v9H4v-9zM7 11l4-8c2 0 3 1 2.5 4L13 9h6c1.5 0 2 1 1.7 2l-2 8c-.3.7-1 1-1.7 1H7",
    playlists: "M4 6h12M4 12h12M4 18h7M16 15l5 3-5 3z",
    clips: "M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM8 8l12 10M8 16L20 6",
    bell: "M6 9a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9M10 21h4",
    queue: "M12 4v11M7 11l5 5 5-5M5 20h14",
    cog: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1",
  };
  function icon(name, size = 20) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", PATHS[name]);
    svg.append(p);
    return svg;
  }
  function logoMark(size = 28) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", size); svg.setAttribute("height", size); svg.setAttribute("viewBox", "0 0 32 32"); svg.setAttribute("aria-hidden", "true");
    const r = document.createElementNS(ns, "rect"); r.setAttribute("width", 32); r.setAttribute("height", 32); r.setAttribute("rx", 9); r.setAttribute("fill", "#d97a4e");
    const p = document.createElementNS(ns, "path"); p.setAttribute("d", "M12 9.5l11 6.5-11 6.5z"); p.setAttribute("fill", "#16130e");
    svg.append(r, p);
    return svg;
  }
  const logo = (props = {}) => h(props.href ? "a" : "div", { class: "logo", ...props }, logoMark(), h("span", null, "Better", h("b", null, "YT")));

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { status: res.status });
    return data;
  }

  const root = document.getElementById("app");
  const state = { status: null, account: null };

  function render(view) {
    root.replaceChildren(view);
    const first = root.querySelector("[autofocus]");
    if (first) first.focus();
  }

  /** Disables a button while a request runs and shows any error. */
  async function busy(button, errorEl, fn) {
    errorEl.textContent = "";
    button.disabled = true;
    try { await fn(); } catch (err) { errorEl.textContent = err.message; }
    finally { button.disabled = false; }
  }

  // ---------- first-run setup ----------
  function setupView() {
    document.title = "Set up · Better-YT";
    const s = { step: 0, code: "", checks: null, settings: { cache: "50 GB", quality: "1080p", comments: true, stream: false, vpn: false } };
    const TOTAL = 5;

    function choice(label, key, options) {
      const select = h("select", { class: "btn", "aria-label": label, onChange: (e) => (s.settings[key] = e.target.value) },
        options.map((o) => h("option", { value: o, selected: s.settings[key] === o }, o)));
      return h("div", { class: "row" }, h("span", null, label), select);
    }
    function toggle(label, hint, key) {
      const btn = h("button", { class: "btn", role: "switch", "aria-checked": String(s.settings[key]), "aria-label": label }, s.settings[key] ? "On" : "Off");
      btn.addEventListener("click", () => {
        s.settings[key] = !s.settings[key];
        btn.textContent = s.settings[key] ? "On" : "Off";
        btn.setAttribute("aria-checked", String(s.settings[key]));
      });
      return h("div", { class: "row" }, h("span", { class: "row-text" }, label, h("small", null, hint)), btn);
    }

    function draw() {
      const error = h("p", { class: "error", role: "alert" });
      const next = h("button", { class: "btn primary", type: "submit" }, s.step === TOTAL - 1 ? "Create account" : "Continue");
      const back = s.step > 1 ? h("button", { class: "btn", type: "button", onClick: () => { s.step--; draw(); } }, "Back") : h("span");
      let body;
      let submit;

      if (s.step === 0) {
        const input = h("input", { class: "input", name: "code", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", placeholder: "7F3K-92QD", value: s.code, autofocus: true });
        body = [
          h("h1", null, "Welcome to Better-YT"),
          h("p", { class: "muted" }, "Enter the setup code printed in your server’s terminal or Docker logs. It stops anyone else on your network from claiming this server."),
          h("label", { class: "field" }, "Setup code", input),
        ];
        submit = async () => {
          s.code = input.value.trim();
          await api("POST", "/api/setup/code", { code: s.code });
          s.step = 1;
          s.checks = null;
          draw();
        };
      } else if (s.step === 1) {
        const list = h("div", null, h("p", { class: "muted" }, "Checking…"));
        body = [h("h1", null, "Checking your server"), h("p", { class: "muted" }, "Everything Better-YT needs is checked before you go on."), list];
        const show = (r) => {
          s.checks = r;
          list.replaceChildren(...r.checks.map((c) => h("div", { class: "check" }, h("span", null, c.name), h("span", { class: `mono ${c.ok ? "ok" : c.required ? "error" : ""}` }, `${c.ok ? "✓" : c.required ? "✕" : "–"} ${c.detail}`))));
          const blocked = r.checks.some((c) => c.required && !c.ok);
          next.disabled = blocked;
          if (blocked) error.textContent = "Fix the items marked ✕, then reload this page.";
        };
        if (s.checks) show(s.checks);
        else {
          next.disabled = true;
          api("POST", "/api/setup/checks", { code: s.code }).then(show, (err) => (error.textContent = err.message));
        }
        submit = async () => { s.step = 2; draw(); };
      } else if (s.step === 2) {
        body = [
          h("h1", null, "Storage"),
          h("p", { class: "muted" }, "Your media folder is set when Better-YT is installed. To change it, run the installer again."),
          h("div", { class: "path" }, s.checks?.mediaDir || "", h("div", { class: "mono" }, s.checks?.mediaFree || "")),
          choice("Cache size limit", "cache", ["50 GB", "100 GB", "200 GB", "No limit"]),
          h("p", { class: "mono" }, "The limit applies to videos that can be cleaned up. Downloads you keep never count."),
        ];
        submit = async () => { s.step = 3; draw(); };
      } else if (s.step === 3) {
        body = [
          h("h1", null, "Preferences"),
          h("p", { class: "muted" }, "You can change all of these later in Server settings."),
          choice("Download quality", "quality", ["1080p", "720p", "Best available"]),
          toggle("Download comments", "Slower on popular videos.", "comments"),
          toggle("Stream with Invidious", "Play videos without saving them. Needs extra setup.", "stream"),
          toggle("Use a VPN (Gluetun)", "Send YouTube traffic through a VPN. Needs extra setup.", "vpn"),
        ];
        submit = async () => { s.step = 4; draw(); };
      } else {
        const field = (label, name, type, extra = {}) => h("label", { class: "field" }, label, h("input", { class: "input", name, type, required: true, ...extra }));
        body = [
          h("h1", null, "Create your admin account"),
          h("p", { class: "muted" }, "The last step. This account can change everything on the server."),
          field("Name", "name", "text", { autocomplete: "name", autofocus: true }),
          field("Email", "email", "email", { autocomplete: "email" }),
          field("Password", "password", "password", { autocomplete: "new-password", minlength: 8 }),
          field("Password again", "again", "password", { autocomplete: "new-password" }),
        ];
        submit = async (form) => {
          const f = new FormData(form);
          if (f.get("password") !== f.get("again")) throw new Error("The passwords don’t match.");
          const { account } = await api("POST", "/api/setup/complete", {
            code: s.code,
            settings: s.settings,
            admin: { name: f.get("name"), email: f.get("email"), password: f.get("password") },
          });
          state.account = account;
          state.status.configured = true;
          history.replaceState(null, "", "/");
          start();
        };
      }

      const form = h("form", { class: "card", noValidate: true }, body, error, h("div", { class: "actions" }, back, next));
      form.addEventListener("submit", (e) => { e.preventDefault(); busy(next, error, () => submit(form)); });
      render(h("div", { class: "centered" }, h("main", { class: "narrow" },
        logo(),
        h("div", { class: "steps", role: "img", "aria-label": `Step ${s.step + 1} of ${TOTAL}` }, Array.from({ length: TOTAL }, (_, i) => h("span", { class: i <= s.step ? "on" : "" }))),
        form,
        h("p", { class: "mono" }, `Step ${s.step + 1} of ${TOTAL} · Better-YT ${state.status.version}`))));
    }
    draw();
  }

  // ---------- sign in ----------
  function signInView() {
    document.title = "Sign in · Better-YT";
    const error = h("p", { class: "error", role: "alert" });
    const submit = h("button", { class: "btn primary", type: "submit" }, "Sign in");
    const form = h("form", { class: "card" },
      h("h1", null, "Sign in"),
      h("label", { class: "field" }, "Email", h("input", { class: "input", name: "email", type: "email", autocomplete: "username", required: true, autofocus: true })),
      h("label", { class: "field" }, "Password", h("input", { class: "input", name: "password", type: "password", autocomplete: "current-password", required: true })),
      error, submit);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const f = new FormData(form);
      busy(submit, error, async () => {
        const { account } = await api("POST", "/api/auth/sign-in", { email: f.get("email"), password: f.get("password") });
        state.account = account;
        start();
      });
    });
    render(h("div", { class: "centered" }, h("main", { class: "narrow small" }, logo(), form)));
  }

  // ---------- app shell ----------
  const NAV = [
    { path: "/", label: "Home", icon: "home" },
    { path: "/subscriptions", label: "Subscriptions", icon: "subs" },
    { path: "/watch-later", label: "Watch later", icon: "later" },
    { path: "/liked", label: "Liked", icon: "liked" },
    { path: "/playlists", label: "Playlists", icon: "playlists" },
    { path: "/clips", label: "Clips", icon: "clips" },
  ];
  const placeholder = (title, empty, text, extra = {}) => ({ title, ...extra, view: () => emptyState(empty, text) });
  const PAGES = {
    "/": { title: "Home", view: homeView },
    "/add": { title: "Add from YouTube", view: addView },
    "/queue": { title: "Queue", view: queueView },
    "/search": { title: "Search", view: searchView },
    "/subscriptions": { title: "Subscriptions", view: subscriptionsView },
    "/watch-later": placeholder("Watch later", "Nothing saved for later", "Videos here are never deleted by cleanup."),
    "/liked": placeholder("Liked", "No liked videos yet", "Videos you like will appear here."),
    "/playlists": placeholder("Playlists", "No playlists yet", "Your playlists will appear here."),
    "/clips": placeholder("Clips", "No clips yet", "Clips you cut from videos will appear here."),
    "/preferences": placeholder("Preferences", "Coming soon", "Your personal settings arrive in a later part of the build."),
    "/settings": placeholder("Server settings", "Coming soon", "Server settings arrive in a later part of the build.", { admin: true }),
  };

  /** Each page render gets a lifetime; listeners and timers end with it. */
  let life = new AbortController();
  function every(ms, fn) {
    const t = setInterval(fn, ms);
    life.signal.addEventListener("abort", () => clearInterval(t), { once: true });
  }

  const emptyState = (title, text, ...extra) => h("div", { class: "empty" }, h("h2", null, title), h("p", { class: "muted" }, text), extra);
  const isLink = (text) => /(^|\/\/|\.)(youtube\.com|youtu\.be)\/|^@[\w.-]{3,}$/i.test(text.trim());

  function duration(sec) {
    if (!Number.isFinite(sec)) return "";
    const h_ = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s_ = Math.floor(sec % 60);
    return (h_ ? `${h_}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(s_).padStart(2, "0")}`;
  }

  function videoCard(v, { current = false } = {}) {
    const p = v.progress && !v.progress.completed && v.progress.duration ? Math.min(100, (v.progress.position / v.progress.duration) * 100) : null;
    const fill = p != null ? h("span", { class: "watched", "data-pct": p }) : null;
    const thumb = h("span", { class: "thumb" }, v.thumb ? h("img", { src: v.thumb, alt: "", loading: "lazy" }) : null,
      v.duration ? h("span", { class: "time" }, duration(v.duration)) : null, fill);
    if (fill) fill.style.width = `${p}%`;
    const meta = [v.channel, v.inLibrary === false ? "Not downloaded" : null, v.progress?.completed ? "Watched" : null].filter(Boolean).join(" · ");
    return h("a", { class: `card-v${current ? " current" : ""}`, href: `/watch/${v.id}`, "aria-current": current ? "true" : null }, thumb, h("span", { class: "card-title" }, v.title), h("span", { class: "mono" }, meta));
  }

  const unfinished = (v) => v.progress && !v.progress.completed;
  const chips = (options, value, onPick) => h("div", { class: "chips", role: "group" },
    options.map((o) => h("button", { class: `chip${o === value ? " on" : ""}`, "aria-pressed": String(o === value), onClick: () => onPick(o) }, o)));

  /** The banner: the 10 most recently watched unfinished videos. Hover plays a silent overview. */
  function hero(list) {
    let i = 0;
    let overview = null;
    const bg = h("img", { class: "hero-bg", alt: "" });
    const title = h("h2", { class: "hero-title" });
    const left = h("span", { class: "mono" });
    const bar = h("span", { class: "fill" });
    const resume = h("a", { class: "btn primary" });
    const count = h("span", { class: "mono" });
    const row = h("div", { class: "row-scroll" });
    const section = h("section", { class: "hero", "aria-label": "Continue watching" },
      bg, h("div", { class: "hero-shade" }),
      h("div", { class: "hero-body" }, title, h("div", { class: "hero-progress" }, h("span", { class: "bar" }, bar), left),
        h("div", { class: "toolbar" }, resume, h("span", { class: "spacer" }),
          list.length > 1 ? [h("button", { class: "icon-btn round", "aria-label": "Previous", onClick: () => show(i - 1) }, "‹"), count,
            h("button", { class: "icon-btn round", "aria-label": "Next", onClick: () => show(i + 1) }, "›")] : null)));

    function stopOverview() {
      if (!overview) return;
      clearInterval(overview.timer);
      clearTimeout(overview.wait);
      overview.video?.remove();
      overview = null;
    }
    function startOverview() {
      stopOverview();
      const v = list[i];
      overview = { wait: setTimeout(() => {
        const video = h("video", { class: "hero-bg hero-video", muted: true, playsinline: true, preload: "auto", src: `/media/video/${v.id}`, "aria-hidden": "true" });
        video.muted = true;
        let part = 0;
        const jump = () => {
          if (!video.duration) return;
          video.currentTime = video.duration * (0.1 + 0.2 * (part++ % 5));
          video.play().catch(() => {});
        };
        video.addEventListener("loadedmetadata", jump, { once: true });
        bg.after(video);
        overview.video = video;
        overview.timer = setInterval(jump, 3000);
      }, 500) };
    }
    function show(n) {
      stopOverview();
      i = (n + list.length) % list.length;
      const v = list[i];
      bg.src = v.thumb || "";
      title.textContent = v.title;
      const leftSec = Math.max(0, (v.progress.duration || v.duration || 0) - v.progress.position);
      left.textContent = `${duration(Math.round(leftSec))} left`;
      bar.style.width = `${Math.min(100, (v.progress.position / (v.progress.duration || v.duration || 1)) * 100)}%`;
      resume.textContent = `Resume ${duration(Math.round(v.progress.position))}`;
      resume.href = `/watch/${v.id}`;
      count.textContent = `${i + 1} / ${list.length}`;
      row.replaceChildren(...list.map((x, k) => videoCard(x, { current: k === i })));
      row.children[i]?.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (hovering && !onButton) startOverview();
    }

    let hovering = false;
    let onButton = false;
    section.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") { hovering = true; startOverview(); } });
    section.addEventListener("pointerleave", () => { hovering = false; stopOverview(); });
    section.addEventListener("pointerover", (e) => {
      const now = Boolean(e.target.closest("button, a"));
      if (now === onButton) return;
      onButton = now;
      if (!hovering) return;
      if (onButton) stopOverview(); else startOverview();
    });
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    every(7000, () => { if (!hovering && !reduced && list.length > 1 && document.visibilityState === "visible") show(i + 1); });
    life.signal.addEventListener("abort", stopOverview, { once: true });
    show(0);
    return [section, h("h2", { class: "row-head" }, "Also in progress"), row];
  }

  async function homeView() {
    const { videos } = await api("GET", "/api/library");
    if (!videos.length) return emptyState("Nothing here yet", "Paste a YouTube link into the search box at the top to download your first video, or open a channel to subscribe.");
    const inProgress = videos.filter(unfinished).sort((a, b) => b.progress.at - a.progress.at).slice(0, 10);
    const grid = h("div", { class: "grid" });
    let filter = "All";
    const FILTERS = { All: () => true, Unwatched: (v) => !v.progress, "In progress": unfinished, Watched: (v) => v.progress?.completed };
    const bar = h("div");
    const draw = () => {
      bar.replaceChildren(chips(Object.keys(FILTERS), filter, (f) => { filter = f; draw(); }));
      const shown = videos.filter(FILTERS[filter]);
      grid.replaceChildren(...(shown.length ? shown.map((v) => videoCard(v)) : [h("p", { class: "muted" }, "Nothing here.")]));
    };
    draw();
    return h("div", { class: "home" }, inProgress.length ? hero(inProgress) : null, bar, grid);
  }

  function channelChip(ch) {
    const initial = h("span", { class: "avatar-sm" }, ch.avatar ? h("img", { src: ch.avatar, alt: "" }) : (ch.name || "?")[0].toUpperCase());
    return h("a", { class: "channel-chip", href: `/channel/${ch.id}` }, initial, h("span", null, ch.name));
  }

  function subscribeButton(ch, onChange) {
    const btn = h("button", { class: `btn ${ch.subscribed ? "" : "primary"}`, "aria-pressed": String(Boolean(ch.subscribed)) }, ch.subscribed ? "Subscribed" : "Subscribe");
    const error = h("span", { class: "error" });
    btn.addEventListener("click", () => busy(btn, error, async () => {
      if (ch.subscribed) await api("DELETE", `/api/subscriptions/${ch.id}`);
      else await api("POST", "/api/subscriptions", { channel: ch.id, mode: "new" });
      ch.subscribed = !ch.subscribed;
      btn.textContent = ch.subscribed ? "Subscribed" : "Subscribe";
      btn.className = `btn ${ch.subscribed ? "" : "primary"}`;
      btn.setAttribute("aria-pressed", String(ch.subscribed));
      refreshSidebar();
      onChange?.(ch);
    }));
    return h("span", { class: "toolbar" }, btn, error);
  }

  async function watchView(id) {
    const data = await api("GET", `/api/watch/${encodeURIComponent(id)}`);
    const v = data.video;
    document.title = `${v.title} · Better-YT`;
    let stage;
    if (v.inLibrary) {
      const player = h("video", { class: "player", src: `/media/video/${v.id}`, poster: v.thumb, controls: true, autoplay: true, preload: "metadata", playsinline: true });
      const start = data.progress && !data.progress.completed ? data.progress.position : 0;
      if (start) player.addEventListener("loadedmetadata", () => { player.currentTime = start; }, { once: true });
      let last = 0;
      const save = (force) => {
        if (!player.duration || (!force && Math.abs(player.currentTime - last) < 10)) return;
        last = player.currentTime;
        api("POST", `/api/videos/${v.id}/progress`, { position: player.currentTime, duration: player.duration }).catch(() => {});
      };
      player.addEventListener("timeupdate", () => save(false));
      player.addEventListener("pause", () => save(true));
      player.addEventListener("ended", () => save(true));
      life.signal.addEventListener("abort", () => save(true), { once: true });
      stage = player;
    } else {
      const note = h("p", { class: "muted" });
      const error = h("p", { class: "error", role: "alert" });
      const btn = h("button", { class: "btn primary" }, "Download and play");
      const poll = () => api("GET", `/api/watch/${v.id}`).then((d) => {
        if (d.video.inLibrary) return shell();
        note.textContent = d.video.queue === "downloading" ? "Downloading… it will start playing here." : d.video.queue === "waiting" ? "Waiting in the queue…" : d.video.queue === "failed" ? "The download failed. See the queue for details." : "";
      }).catch(() => {});
      btn.addEventListener("click", () => busy(btn, error, async () => {
        await api("POST", `/api/watch/${v.id}/fetch`, {});
        btn.hidden = true;
        poll();
        every(2000, poll);
      }));
      if (v.queue === "waiting" || v.queue === "downloading") { btn.hidden = true; poll(); every(2000, poll); }
      stage = h("div", { class: "player not-saved" }, v.thumb ? h("img", { src: v.thumb, alt: "" }) : null,
        h("div", { class: "not-saved-body" }, h("strong", null, "Not on your server yet"), btn, note, error));
    }
    const ch = data.channel;
    const desc = v.description ? h("details", { class: "desc" }, h("summary", null, v.description.split("\n")[0].slice(0, 140) || "Description"), h("p", null, v.description)) : null;
    return h("div", { class: "watch-layout" },
      h("div", { class: "watch" }, stage,
        h("h1", { class: "watch-title" }, v.title),
        h("div", { class: "toolbar" }, ch ? channelChip(ch) : v.channel ? h("span", null, v.channel) : null, ch ? subscribeButton(ch) : null,
          h("span", { class: "spacer" }), v.duration ? h("span", { class: "mono" }, duration(v.duration)) : null),
        desc),
      h("aside", { class: "up-next" }, h("h2", null, "Up next"), data.upNext.length ? data.upNext.map((x) => videoCard(x)) : h("p", { class: "muted" }, "Download more videos to see them here.")));
  }

  async function searchView() {
    const params = new URLSearchParams(location.search);
    const q = params.get("q") || "";
    const where = params.get("where") === "youtube" ? "youtube" : "library";
    const tabs = chips(["On this server", "YouTube"], where === "youtube" ? "YouTube" : "On this server", (t) =>
      go(`/search?q=${encodeURIComponent(q)}${t === "YouTube" ? "&where=youtube" : ""}`));
    if (!q) return h("div", null, tabs, emptyState("Search your videos", "Type in the search box at the top. Switch to YouTube to search there."));
    const { results } = await api("GET", `/api/search?q=${encodeURIComponent(q)}&where=${where}`);
    const note = results.length ? null : emptyState(where === "youtube" ? "Nothing found on YouTube" : "Nothing on your server matches", where === "youtube" ? "Try different words." : "Try the YouTube tab.");
    return h("div", null, tabs, h("p", { class: "mono" }, `${results.length} result${results.length === 1 ? "" : "s"} for “${q}”`), note, h("div", { class: "grid" }, results.map((r) => videoCard(r))));
  }

  async function subscriptionsView() {
    const { channels, feed } = await api("GET", "/api/subscriptions");
    if (!channels.length) return emptyState("No subscriptions yet", "Paste a channel link (or @handle) into the search box, or open a channel from a video, then press Subscribe.");
    return h("div", null,
      h("div", { class: "channel-row" }, channels.map(channelChip)),
      h("div", { class: "grid" }, feed.map((v) => videoCard(v))));
  }

  async function channelView(id) {
    const data = await api("GET", `/api/channels/${encodeURIComponent(id)}`);
    const ch = data.channel;
    document.title = `${ch.name} · Better-YT`;
    let tab = "All";
    let query = "";
    const grid = h("div", { class: "grid" });
    const tabsWrap = h("div");
    const search = h("input", { class: "input slim", type: "search", "aria-label": "Search this channel", placeholder: "Search this channel" });
    search.addEventListener("input", () => { query = search.value.trim().toLowerCase(); draw(); });
    const about = h("p", { class: "desc" }, ch.description || "No description.");
    const settings = h("div", { class: "card", hidden: true });
    const mode = h("select", { class: "btn", "aria-label": "What to download from this channel" },
      [["new", "Download new uploads"], ["all", "Download the whole channel"], ["none", "Don’t download, just follow"]]
        .filter(([v]) => v !== "all" || ch.mode === "all").map(([v, label]) => h("option", { value: v, selected: ch.mode === v }, label)));
    const modeErr = h("span", { class: "error" });
    mode.addEventListener("change", () => api("PUT", `/api/subscriptions/${ch.id}`, { mode: mode.value }).then(() => (modeErr.textContent = ""), (e) => (modeErr.textContent = e.message)));
    const drawSettings = () => settings.replaceChildren(h("h2", null, "Channel settings"),
      ch.subscribed ? h("div", { class: "row" }, h("span", null, "What to download"), mode) : h("p", { class: "muted" }, "Subscribe to choose what gets downloaded from this channel."), modeErr);
    drawSettings();
    const cog = h("button", { class: "icon-btn round", "aria-label": "Channel settings", "aria-expanded": "false" }, icon("cog"));
    cog.addEventListener("click", () => { settings.hidden = !settings.hidden; cog.setAttribute("aria-expanded", String(!settings.hidden)); });
    const refreshBtn = h("button", { class: "btn" }, "Refresh");
    const refreshNote = h("span", { class: "mono" });
    refreshBtn.addEventListener("click", () => busy(refreshBtn, refreshNote, async () => {
      const r = await api("POST", `/api/channels/${ch.id}/refresh`, {});
      refreshNote.textContent = r.fresh ? `${r.fresh} new` : "Up to date";
      setTimeout(shell, 800);
    }));

    function draw() {
      tabsWrap.replaceChildren(chips(["All", "Downloaded", "About"], tab, (t) => { tab = t; draw(); }));
      about.hidden = tab !== "About";
      search.hidden = tab === "About";
      grid.hidden = tab === "About";
      const list = tab === "Downloaded" ? data.saved : [...data.saved, ...data.listed];
      const shown = list.filter((v) => !query || v.title.toLowerCase().includes(query));
      grid.replaceChildren(...(shown.length ? shown.map((v) => videoCard(v)) : [h("p", { class: "muted" }, query ? `No videos match “${search.value}”.` : tab === "Downloaded" ? "Nothing downloaded from this channel yet." : "No videos listed yet.")]));
    }
    draw();
    const banner = h("div", { class: "banner" });
    if (ch.banner) banner.style.backgroundImage = `url("${ch.banner}")`;
    return h("div", { class: "channel" }, banner,
      h("div", { class: "channel-head" },
        h("span", { class: "avatar-lg" }, ch.avatar ? h("img", { src: ch.avatar, alt: "" }) : ch.name[0].toUpperCase()),
        h("div", { class: "channel-name" }, h("h1", null, ch.name), h("span", { class: "mono" }, [ch.handle, `${data.saved.length} downloaded`].filter(Boolean).join(" · "))),
        subscribeButton(ch, () => { mode.value = "new"; drawSettings(); }), cog, refreshBtn, refreshNote),
      settings,
      h("div", { class: "toolbar" }, tabsWrap, h("span", { class: "spacer" }), search),
      grid, about);
  }

  async function refreshSidebar() {
    const list = document.querySelector(".side-channels");
    if (!list) return;
    try {
      const { channels } = await api("GET", "/api/subscriptions");
      list.replaceChildren(...(channels.length
        ? channels.map((c) => h("a", { class: "nav-link channel-link", href: `/channel/${c.id}`, title: c.name, "aria-current": location.pathname === `/channel/${c.id}` ? "page" : null },
          h("span", { class: "avatar-sm" }, c.avatar ? h("img", { src: c.avatar, alt: "" }) : c.name[0].toUpperCase()), h("span", { class: "label" }, c.name)))
        : [h("p", { class: "side-empty" }, "Channels you subscribe to appear here.")]));
    } catch { /* keep what's there */ }
  }

  async function addView() {
    const text = new URLSearchParams(location.search).get("link") || "";
    const box = h("div", { class: "card add-card" }, h("p", { class: "muted" }, "Looking up the link…"));
    const error = h("p", { class: "error", role: "alert" });
    let info;
    try {
      info = await api("POST", "/api/links/resolve", { text });
    } catch (err) {
      return emptyState("Couldn’t read that link", err.message);
    }
    const keep = h("select", { class: "btn", "aria-label": "What happens to these videos" },
      h("option", { value: "keep" }, "Keep forever"), h("option", { value: "cache" }, "Can be cleaned up"));
    const items = info.kind === "video" ? [{ id: info.id }] : info.entries;
    const done = h("p", { class: "ok", role: "status" });
    const go_ = h("button", { class: "btn primary" }, info.kind === "video" ? "Download" : `Download all ${items.length}`);
    go_.addEventListener("click", () => busy(go_, error, async () => {
      const r = await api("POST", "/api/downloads", { items, storage: keep.value });
      done.replaceChildren(`Added ${r.added} to the queue${r.skipped ? `, ${r.skipped} already saved or queued` : ""}. `, h("a", { href: "/queue" }, "Open the queue"));
      go_.disabled = true;
    }));
    let subscribe = null;
    if (info.kind === "channel") {
      const modeSel = h("select", { class: "btn", "aria-label": "What to download" }, h("option", { value: "new" }, "Download new uploads"), h("option", { value: "none" }, "Don’t download, just follow"));
      const subBtn = h("button", { class: "btn primary" }, "Subscribe");
      subBtn.addEventListener("click", () => busy(subBtn, error, async () => {
        const r = await api("POST", "/api/subscriptions", { channel: text, mode: modeSel.value });
        refreshSidebar();
        go(`/channel/${r.channel.id}`);
      }));
      subscribe = h("div", { class: "toolbar" }, modeSel, subBtn);
      go_.className = "btn";
    }
    const heading = info.kind === "video" ? "YouTube video" : `${info.kind === "playlist" ? "Playlist" : "Channel"}: ${info.title || info.id}`;
    box.replaceChildren(
      h("h2", null, heading),
      info.kind === "video"
        ? h("p", { class: "mono" }, `Video ID ${info.id}`)
        : h("ul", { class: "mini-list" }, info.entries.slice(0, 8).map((e) => h("li", null, e.title)), info.entries.length > 8 ? h("li", { class: "muted" }, `and ${info.entries.length - 8} more`) : null),
      info.inLibrary
        ? h("p", null, "Already in your library. ", h("a", { href: `/watch/${info.id}` }, "Watch it"))
        : h("div", { class: "toolbar" }, keep, go_),
      subscribe, error, done);
    return box;
  }

  async function queueView() {
    const isAdmin = state.account.role === "admin";
    const wrap = h("div", { class: "queue" });
    const error = h("p", { class: "error", role: "alert" });
    const act = (fn) => async () => { error.textContent = ""; try { await fn(); await refresh(); } catch (err) { error.textContent = err.message; } };

    const input = h("textarea", { class: "input area", rows: 3, "aria-label": "YouTube links, one per line", placeholder: "Paste video, playlist or channel links, one per line" });
    const keep = h("select", { class: "btn", "aria-label": "What happens to these videos" }, h("option", { value: "keep" }, "Keep forever"), h("option", { value: "cache" }, "Can be cleaned up"));
    const addBtn = h("button", { class: "btn primary" }, "Add to queue");
    const addNote = h("p", { class: "ok", role: "status" });
    addBtn.addEventListener("click", () => busy(addBtn, error, async () => {
      const lines = input.value.split("\n").map((l) => l.trim()).filter(Boolean);
      if (!lines.length) throw new Error("Paste at least one YouTube link.");
      const items = [];
      for (const line of lines) {
        const r = await api("POST", "/api/links/resolve", { text: line });
        if (r.kind === "video") items.push({ id: r.id });
        else items.push(...r.entries);
      }
      const r = await api("POST", "/api/downloads", { items, storage: keep.value });
      addNote.textContent = `Added ${r.added}${r.skipped ? `, ${r.skipped} already saved or queued` : ""}.`;
      input.value = "";
      await refresh();
    }));

    const status = h("span", { class: "mono status" });
    const toggle = isAdmin ? h("button", { class: "btn primary" }) : null;
    const upList = h("div", { class: "list" });
    const history = h("div", { class: "list" });
    const historyHead = h("div", { class: "section-head" });
    const timing = isAdmin ? h("details", { class: "card timing" }) : null;

    function row(item, controls) {
      const pct = item.progress != null ? Math.round(item.progress * 100) : null;
      return h("div", { class: `q-row ${item.status}` },
        h("div", { class: "q-text" },
          h("span", null, item.title),
          item.status === "downloading" ? h("span", { class: "bar", role: "progressbar", "aria-valuenow": pct ?? 0, "aria-valuemin": 0, "aria-valuemax": 100 }, h("span", { class: "fill", "data-pct": pct ?? 0 })) : null,
          item.error ? h("span", { class: `mono ${item.status === "failed" ? "error" : ""}` }, item.error) : item.status === "done" ? h("span", { class: "mono" }, "Downloaded") : null),
        h("div", { class: "q-actions" }, controls));
    }

    async function refresh() {
      const q = await api("GET", "/api/downloads");
      status.textContent = !q.running ? "Stopped" : q.current ? "Downloading" : q.waiting.length ? "Waiting between downloads" : "Idle";
      status.dataset.state = q.running ? "on" : "off";
      if (toggle) {
        toggle.textContent = q.running ? "Stop" : "Start";
        toggle.onclick = act(() => api("PUT", "/api/downloads/settings", { running: !q.running }));
      }
      const up = [];
      if (q.current) up.push(row(q.current, h("button", { class: "btn", onClick: act(() => api("POST", `/api/downloads/${q.current.id}/cancel`, {})) }, "Cancel")));
      q.waiting.forEach((w, i) => up.push(row(w, [
        isAdmin && i > 0 ? h("button", { class: "icon-btn", "aria-label": `Move ${w.title} up`, onClick: act(() => { const ids = q.waiting.map((x) => x.id); [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]; return api("POST", "/api/downloads/reorder", { ids }); }) }, "↑") : null,
        h("button", { class: "icon-btn", "aria-label": `Remove ${w.title}`, onClick: act(() => api("DELETE", `/api/downloads/${w.id}`)) }, "×"),
      ])));
      upList.replaceChildren(...(up.length ? up : [h("p", { class: "muted" }, "Nothing waiting. Paste links above, or a link into the search box.")]));
      for (const fill of upList.querySelectorAll(".fill")) fill.style.width = `${fill.dataset.pct}%`;

      const failed = q.history.filter((x) => x.status === "failed").length;
      historyHead.replaceChildren(h("h2", null, `History · ${q.history.length}`),
        isAdmin ? h("div", { class: "toolbar" },
          failed ? h("button", { class: "btn", onClick: act(() => api("POST", "/api/downloads/retry-failed", {})) }, `Retry failed (${failed})`) : null,
          q.history.length ? h("button", { class: "btn", onClick: act(() => api("POST", "/api/downloads/clear", { what: "history" })) }, "Clear") : null) : null);
      history.replaceChildren(...q.history.map((x) => row(x, [
        x.status === "failed" ? h("button", { class: "btn", onClick: act(() => api("POST", `/api/downloads/${x.id}/retry`, {})) }, "Retry") : null,
        x.status === "done" && x.videoId ? h("a", { class: "btn", href: `/watch/${x.videoId}` }, "Watch") : null,
        h("button", { class: "icon-btn", "aria-label": `Remove ${x.title} from history`, onClick: act(() => api("DELETE", `/api/downloads/${x.id}`)) }, "×"),
      ])));
      if (timing && !timing.dataset.ready) {
        timing.dataset.ready = "1";
        const delay = h("input", { class: "input small", type: "number", min: 0, value: q.delaySeconds, "aria-label": "Wait between downloads, in seconds" });
        const jitter = h("input", { class: "input small", type: "number", min: 0, value: q.jitterSeconds, "aria-label": "Random extra, in seconds" });
        const save = h("button", { class: "btn" }, "Save");
        save.addEventListener("click", act(() => api("PUT", "/api/downloads/settings", { delaySeconds: delay.value, jitterSeconds: jitter.value })));
        timing.append(h("summary", null, "Timing"),
          h("p", { class: "muted" }, "Pausing between downloads keeps the pattern from looking automated."),
          h("div", { class: "toolbar" }, h("label", { class: "field inline" }, "Wait (seconds)", delay), h("label", { class: "field inline" }, "Random extra ±", jitter), save));
      }
    }

    wrap.append(
      h("div", { class: "section-head" }, status, toggle),
      h("div", { class: "card" }, input, h("div", { class: "toolbar" }, keep, h("span", { class: "spacer" }), addBtn), addNote),
      error,
      h("h2", null, "Up next"), upList,
      timing,
      historyHead, history);
    await refresh();
    every(1500, () => refresh().catch(() => {}));
    return wrap;
  }

  function menuButton(button, buildMenu) {
    const wrap = h("div", { class: "menu-wrap" }, button);
    let menu = null;
    const opts = { signal: life.signal };
    const close = () => { if (menu) { menu.remove(); menu = null; button.setAttribute("aria-expanded", "false"); } };
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      if (menu) return close();
      document.dispatchEvent(new Event("byt:close-menus"));
      menu = buildMenu(close);
      wrap.append(menu);
      button.setAttribute("aria-expanded", "true");
    });
    document.addEventListener("byt:close-menus", close, opts);
    document.addEventListener("click", (e) => { if (menu && !wrap.contains(e.target)) close(); }, opts);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); }, opts);
    return wrap;
  }

  function go(path) {
    if (location.pathname + location.search !== path) history.pushState(null, "", path);
    shell();
  }

  function shell() {
    life.abort();
    life = new AbortController();
    const account = state.account;
    const isAdmin = account.role === "admin";
    let path = location.pathname;
    const watch = /^\/watch\/([A-Za-z0-9_-]{11})$/.exec(path);
    const chan = /^\/channel\/(UC[A-Za-z0-9_-]{22})$/.exec(path);
    let page = watch ? { title: "Watch", view: () => watchView(watch[1]) } : chan ? { title: "Channel", view: () => channelView(chan[1]) } : PAGES[path];
    if (!page || (page.admin && !isAdmin)) { path = "/"; page = PAGES["/"]; }
    document.title = `${page.title} · Better-YT`;

    const collapsed = localStorage.getItem("byt.sidebar") === "collapsed";
    const sidebar = h("nav", { class: `sidebar${collapsed ? " collapsed" : ""}`, "aria-label": "Main" },
      NAV.map((n) => h("a", { class: "nav-link", href: n.path, "aria-current": n.path === path ? "page" : null, title: n.label }, icon(n.icon), h("span", { class: "label" }, n.label))),
      h("div", { class: "side-heading" }, "Channels"),
      h("div", { class: "side-channels" }),
      h("div", { class: "side-foot" },
        h("span", { class: "mono version" }, `Better-YT ${state.status.version}`),
        isAdmin ? h("a", { class: "icon-btn", href: "/settings", "aria-label": "Server settings", title: "Server settings" }, icon("cog")) : null));

    const toggleNav = h("button", { class: "icon-btn", "aria-label": "Toggle sidebar" }, icon("menu"));
    toggleNav.addEventListener("click", () => {
      if (matchMedia("(max-width: 760px)").matches) return sidebar.classList.toggle("open");
      const now = sidebar.classList.toggle("collapsed");
      localStorage.setItem("byt.sidebar", now ? "collapsed" : "open");
    });

    const bell = menuButton(h("button", { class: "icon-btn", "aria-label": "Notifications" }, icon("bell")), () =>
      h("div", { class: "menu", role: "menu" }, h("p", { class: "note" }, "No new videos from your channels.")));

    const avatar = menuButton(h("button", { class: "avatar", "aria-label": `Account: ${account.name}` }, (account.name[0] || "?").toUpperCase()), (close) =>
      h("div", { class: "menu", role: "menu" },
        h("p", { class: "note" }, account.name, h("br"), h("span", { class: "mono" }, account.email)),
        h("a", { href: "/preferences", role: "menuitem", onClick: close }, "Preferences"),
        h("button", { role: "menuitem", onClick: async () => { close(); await api("POST", "/api/auth/sign-out", {}); state.account = null; life.abort(); history.replaceState(null, "", "/"); start(); } }, "Sign out")));

    const search = h("input", { class: "search", type: "search", name: "q", "aria-label": "Search or paste a YouTube link", placeholder: "Search or paste a link", value: path === "/add" ? new URLSearchParams(location.search).get("link") || "" : "" });
    const searchForm = h("form", { class: "search-form", role: "search" }, search);
    searchForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = search.value.trim();
      if (!text) return;
      go(isLink(text) ? `/add?link=${encodeURIComponent(text)}` : `/search?q=${encodeURIComponent(text)}`);
    });
    search.addEventListener("paste", () => setTimeout(() => { if (isLink(search.value)) searchForm.requestSubmit(); }, 0));

    const badge = h("span", { class: "badge", hidden: true });
    const queueLink = h("a", { class: "icon-btn queue-link", href: "/queue", "aria-label": "Download queue", title: "Download queue" }, icon("queue"), badge);
    const updateBadge = () => api("GET", "/api/downloads/summary").then((s) => {
      const n = (s.active ? 1 : 0) + s.waiting;
      badge.hidden = !n && !s.failed;
      badge.textContent = s.failed && !n ? "!" : String(n);
      badge.classList.toggle("bad", Boolean(s.failed));
      queueLink.setAttribute("aria-label", `Download queue: ${n} downloading or waiting${s.failed ? `, ${s.failed} failed` : ""}`);
    }).catch(() => {});
    updateBadge();
    every(5000, updateBadge);

    const content = h("div", { class: "page-body" }, h("p", { class: "muted" }, chan ? "Loading the channel from YouTube…" : "Loading…"));
    const main = h("main", { class: "main", id: "main" }, watch || chan ? null : h("div", { class: "page-head" }, h("h1", null, page.title)), content);
    const thisLife = life;
    Promise.resolve().then(() => page.view()).then(
      (view) => { if (!thisLife.signal.aborted) content.replaceChildren(view); },
      (err) => { if (!thisLife.signal.aborted) content.replaceChildren(emptyState("Something went wrong", err.message)); });

    setTimeout(refreshSidebar, 0);
    render(h("div", { class: "shell" },
      h("header", { class: "topbar" }, toggleNav, logo({ href: "/", "aria-label": "Better-YT home" }), searchForm, h("div", { class: "spacer" }), queueLink, bell, avatar),
      h("div", { class: "body" }, sidebar, main)));
  }

  // Links inside the app change pages without reloading.
  document.addEventListener("click", (e) => {
    const a = e.target.closest("a[href^='/']");
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || a.target) return;
    if (!state.account) return;
    e.preventDefault();
    go(a.getAttribute("href"));
  });
  window.addEventListener("popstate", () => { if (state.account) shell(); });

  async function start() {
    try {
      state.status = await api("GET", "/api/status");
    } catch {
      render(h("div", { class: "centered" }, h("p", { class: "error" }, "Can’t reach the Better-YT server. Check that it’s running, then reload.")));
      return;
    }
    state.account = state.status.account;
    if (!state.status.configured) return setupView();
    if (!state.account) return signInView();
    shell();
  }

  start();
})();
