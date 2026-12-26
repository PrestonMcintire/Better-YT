/* Better-YT browser app: setup, sign-in, and the shell around every page.
 * Plain JavaScript modules, no build step. */
import { h, icon, logo, api, app, render, page, every, busy, emptyState, chips, menuButton, sortable, toast, timeAgo } from "./ui.js";
import { homeView, searchView, subscriptionsView, channelView, addView } from "./pages.js";
import { watchView } from "./watch.js";
import { clipsView, clipView } from "./clips.js";
import { laterView, likedView, savedView, playlistsView, playlistView } from "./lists.js";
import { queueView } from "./queue.js";
import { preferencesView, serverSettingsView } from "./settings.js";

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
        app.account = account;
        app.status.configured = true;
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
      h("p", { class: "mono" }, `Step ${s.step + 1} of ${TOTAL} · Better-YT ${app.status.version}`))));
  }
  draw();
}

// ---------- sign in ----------
const SSO_NOTES = {
  pending: "You’re signed in with single sign-on, but an admin needs to approve your account first. Try again once they have.",
  disabled: "This account is turned off. Ask an admin.",
  failed: "Single sign-on didn’t work. Try again, or ask an admin to check the server log.",
};

function signInView() {
  document.title = "Sign in · Better-YT";
  const sso = app.status.sso || { enabled: false };
  const note = SSO_NOTES[new URLSearchParams(location.search).get("sso")];
  if (note) history.replaceState(null, "", "/");
  let recovering = false;
  const main = h("main", { class: "narrow small" });

  function draw() {
    const error = h("p", { class: "error", role: "alert" });
    const submit = h("button", { class: "btn primary", type: "submit" }, recovering ? "Sign in with the key" : "Sign in");
    const ssoButton = sso.enabled ? h("a", { class: `btn ${sso.only ? "primary" : ""} wide`, href: "/auth/sso/start" }, sso.label) : null;
    const fields = recovering
      ? [h("p", { class: "muted" }, "Enter your email and one of your recovery keys. Each key works once."),
        h("label", { class: "field" }, "Email", h("input", { class: "input", name: "email", type: "email", autocomplete: "username", required: true, autofocus: true })),
        h("label", { class: "field" }, "Recovery key", h("input", { class: "input", name: "key", autocomplete: "off", spellcheck: "false", autocapitalize: "characters", required: true }))]
      : [h("label", { class: "field" }, "Email", h("input", { class: "input", name: "email", type: "email", autocomplete: "username", required: true, autofocus: !sso.only })),
        h("label", { class: "field" }, "Password", h("input", { class: "input", name: "password", type: "password", autocomplete: "current-password", required: true }))];
    const showForm = recovering || !sso.only;
    const form = h("form", { class: "card" },
      h("h1", null, "Sign in"),
      note ? h("p", { class: "notice", role: "status" }, note) : null,
      ssoButton,
      ssoButton && showForm && !recovering ? h("div", { class: "or" }, "or") : null,
      showForm ? [fields, error, submit] : null,
      h("button", { class: "link-btn muted", type: "button", onClick: () => { recovering = !recovering; draw(); } }, recovering ? "Back to signing in" : "Lost access? Use a recovery key"));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const f = new FormData(form);
      busy(submit, error, async () => {
        const { account } = recovering
          ? await api("POST", "/api/auth/recover", { email: f.get("email"), key: f.get("key") })
          : await api("POST", "/api/auth/sign-in", { email: f.get("email"), password: f.get("password") });
        app.account = account;
        start();
      });
    });
    main.replaceChildren(logo(), form);
    main.querySelector("[autofocus]")?.focus();
  }
  draw();
  render(h("div", { class: "centered" }, main));
}

// ---------- app shell ----------

/** "v2.0.0" with a small tag for a pre-release like "dev"; the full name on hover. */
function versionLabel(version) {
  const [main, pre] = String(version || "").split(/-(.+)/);
  return h("span", { class: "version", title: `Better-YT ${version}` }, `v${main}`, pre ? h("span", { class: "version-tag" }, pre) : null);
}
const NAV = [
  { path: "/", label: "Home", icon: "home", fixed: true },
  { path: "/subscriptions", label: "Subscriptions", icon: "subs" },
  { path: "/watch-later", label: "Watch later", icon: "later" },
  { path: "/liked", label: "Liked", icon: "liked" },
  { path: "/saved", label: "Saved", icon: "save" },
  { path: "/playlists", label: "Playlists", icon: "playlists" },
  { path: "/clips", label: "Clips", icon: "clips" },
];
const PAGES = {
  "/": { title: "Home", view: homeView },
  "/add": { title: "Add from YouTube", view: addView },
  "/queue": { title: "Queue", view: queueView },
  "/search": { title: "Search", view: searchView },
  "/subscriptions": { title: "Subscriptions", view: subscriptionsView },
  "/watch-later": { title: "Watch later", view: laterView },
  "/liked": { title: "Liked", view: likedView },
  "/saved": { title: "Saved", view: savedView },
  "/playlists": { title: "Playlists", view: playlistsView },
  "/clips": { title: "Clips", view: clipsView },
  "/preferences": { title: "Preferences", view: preferencesView },
  "/settings": { title: "Server settings", view: serverSettingsView, admin: true },
};
const ROUTES = [
  [/^\/watch\/([A-Za-z0-9_-]{11})$/, (m) => ({ title: "Watch", bare: true, view: () => watchView(m[1]) })],
  [/^\/clip\/(clip-[a-f0-9]{8})$/, (m) => ({ title: "Clip", bare: true, view: () => clipView(m[1]) })],
  [/^\/channel\/(UC[A-Za-z0-9_-]{22})$/, (m) => ({ title: "Channel", bare: true, loading: "Loading the channel from YouTube…", view: () => channelView(m[1]) })],
  [/^\/playlist\/(\d{1,12})$/, (m) => ({ title: "Playlist", bare: true, view: () => playlistView(m[1]) })],
];

const isLink = (text) => /(^|\/\/|\.)(youtube\.com|youtu\.be)\/|^@[\w.-]{3,}$/i.test(text.trim());

function go(path, { replace = false } = {}) {
  if (replace) history.replaceState(null, "", path);
  else if (location.pathname + location.search !== path) history.pushState(null, "", path);
  shell();
}
app.go = go;

/** Applies the saved order to sidebar items, keeping anything new at the end. */
function ordered(items, keyOf) {
  const order = app.prefs.sidebarOrder || [];
  const rank = (it) => { const i = order.indexOf(keyOf(it)); return i < 0 ? 1e6 : i; };
  return items.map((it, i) => [it, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([it]) => it);
}
function saveOrder() {
  const keys = [...document.querySelectorAll(".sidebar [data-key]")].map((el) => el.dataset.key);
  app.prefs.sidebarOrder = keys;
  api("PUT", "/api/preferences", { sidebarOrder: keys }).catch((e) => toast(e.message));
}

async function refreshSidebar() {
  const list = document.querySelector(".side-channels");
  if (!list) return;
  try {
    const { channels } = await api("GET", "/api/subscriptions");
    list.replaceChildren(...(channels.length
      ? ordered(channels, (c) => `ch:${c.id}`).map((c) => h("a", { class: "nav-link channel-link", href: `/channel/${c.id}`, title: c.name, "data-key": `ch:${c.id}`, "aria-current": location.pathname === `/channel/${c.id}` ? "page" : null },
        h("span", { class: "avatar-sm" }, c.avatar ? h("img", { src: c.avatar, alt: "" }) : c.name[0].toUpperCase()), h("span", { class: "label" }, c.name)))
      : [h("p", { class: "side-empty" }, "Channels you subscribe to appear here.")]));
  } catch { /* keep what's there */ }
}
app.refreshSidebar = refreshSidebar;

/** The bell: new uploads from your channels, and which channels may ring it. */
function bellButton() {
  const dot = h("span", { class: "badge", hidden: true });
  const btn = h("button", { class: "icon-btn queue-link", "aria-label": "Notifications" }, icon("bell"), dot);
  const update = () => api("GET", "/api/bell").then((b) => {
    dot.hidden = !b.unread;
    dot.textContent = b.unread > 9 ? "9+" : String(b.unread);
    btn.setAttribute("aria-label", b.unread ? `Notifications: ${b.unread} new` : "Notifications");
  }).catch(() => {});
  update();
  every(60000, update);
  return menuButton(btn, (close) => {
    let tab = "Latest uploads";
    const body = h("div", { class: "bell-body" }, h("p", { class: "note" }, "Loading…"));
    const head = h("div", { class: "bell-head" });
    const draw = async () => {
      head.replaceChildren(chips(["Latest uploads", "Channels"], tab, (t) => { tab = t; draw(); }, "Notifications"));
      if (tab === "Latest uploads") {
        const b = await api("GET", "/api/bell");
        body.replaceChildren(...(b.items.length ? b.items.map((v) => h("a", { class: `bell-item${v.unread ? " unread" : ""}`, href: `/watch/${v.id}`, onClick: close },
          h("span", { class: "thumb" }, h("img", { src: v.thumb, alt: "", loading: "lazy" })),
          h("span", { class: "bell-text" }, h("span", { class: "card-title" }, v.title), h("span", { class: "mono" }, `${v.channel} · ${timeAgo(v.at)}`))))
          : [h("p", { class: "note" }, "No new videos from your channels yet. New uploads show up here after the hourly check.")]));
        if (b.unread) api("POST", "/api/bell/seen", {}).then(() => { dot.hidden = true; btn.setAttribute("aria-label", "Notifications"); }).catch(() => {});
      } else {
        const { channels } = await api("GET", "/api/subscriptions");
        body.replaceChildren(...(channels.length ? channels.map((c) => h("div", { class: "bell-channel" },
          h("span", { class: "avatar-sm" }, c.avatar ? h("img", { src: c.avatar, alt: "" }) : c.name[0].toUpperCase()),
          h("span", { class: "bell-name" }, c.name),
          h("div", { class: "seg", role: "group", "aria-label": `Notifications from ${c.name}` },
            [["All", true], ["None", false]].map(([label, on]) => h("button", { class: c.notify === on ? "on" : "", "aria-pressed": String(c.notify === on), onClick: async (e) => {
              e.stopPropagation();
              await api("PUT", `/api/subscriptions/${c.id}/notify`, { notify: on });
              draw();
            } }, label)))))
          : [h("p", { class: "note" }, "Subscribe to channels to get notified about their uploads.")]));
      }
    };
    draw().catch((e) => body.replaceChildren(h("p", { class: "note error" }, e.message)));
    return h("div", { class: "menu bell-menu", role: "dialog", "aria-label": "Notifications" }, head, body);
  });
}

function shell() {
  page.life.abort();
  page.life = new AbortController();
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  const account = app.account;
  const isAdmin = account.role === "admin";
  let path = location.pathname;
  let pg = PAGES[path];
  for (const [re, make] of ROUTES) { const m = re.exec(path); if (m) pg = make(m); }
  if (!pg || (pg.admin && !isAdmin)) { path = "/"; pg = PAGES["/"]; history.replaceState(null, "", "/"); }
  document.title = `${pg.title} · Better-YT`;

  const collapsed = localStorage.getItem("byt.sidebar") === "collapsed";
  const navLink = (n) => h("a", { class: "nav-link", href: n.path, "aria-current": n.path === path ? "page" : null, title: n.label, "data-key": n.fixed ? null : n.path }, icon(n.icon), h("span", { class: "label" }, n.label));
  const navList = h("div", { class: "side-nav" }, navLink(NAV[0]), ordered(NAV.slice(1), (n) => n.path).map(navLink));
  const channels = h("div", { class: "side-channels" });
  const sidebar = h("nav", { class: `sidebar${collapsed ? " collapsed" : ""}`, "aria-label": "Main" },
    navList,
    h("div", { class: "side-heading" }, "Channels"),
    channels,
    h("div", { class: "side-foot" },
      versionLabel(app.status.version),
      isAdmin ? h("a", { class: "icon-btn", href: "/settings", "aria-label": "Server settings", title: "Server settings" }, icon("cog")) : null));
  sortable(navList, ".nav-link", saveOrder);
  sortable(channels, ".channel-link", saveOrder);
  sidebar.addEventListener("click", (e) => { if (e.target.closest("a") && sidebar.classList.contains("open")) sidebar.classList.remove("open"); });

  const toggleNav = h("button", { class: "icon-btn", "aria-label": "Toggle sidebar" }, icon("menu"));
  toggleNav.addEventListener("click", () => {
    if (matchMedia("(max-width: 760px)").matches) return sidebar.classList.toggle("open");
    const now = sidebar.classList.toggle("collapsed");
    localStorage.setItem("byt.sidebar", now ? "collapsed" : "open");
  });

  const avatar = menuButton(h("button", { class: "avatar", "aria-label": `Account: ${account.name}` }, (account.name[0] || "?").toUpperCase()), (close) =>
    h("div", { class: "menu", role: "menu" },
      h("p", { class: "note" }, account.name, h("br"), h("span", { class: "mono" }, account.email)),
      h("a", { href: "/preferences", role: "menuitem", onClick: close }, "Preferences"),
      isAdmin ? h("a", { href: "/settings", role: "menuitem", onClick: close }, "Server settings") : null,
      h("button", { role: "menuitem", onClick: async () => { close(); await api("POST", "/api/auth/sign-out", {}); app.account = null; page.life.abort(); history.replaceState(null, "", "/"); start(); } }, "Sign out")));

  const search = h("input", { class: "search", type: "search", name: "q", "aria-label": "Search or paste a YouTube link", placeholder: "Search or paste a link",
    value: path === "/add" ? new URLSearchParams(location.search).get("link") || "" : path === "/search" ? new URLSearchParams(location.search).get("q") || "" : "" });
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

  const content = h("div", { class: "page-body" }, h("p", { class: "muted" }, pg.loading || "Loading…"));
  const main = h("main", { class: "main", id: "main" }, pg.bare ? null : h("div", { class: "page-head" }, h("h1", null, pg.title)), content);
  const thisLife = page.life;
  Promise.resolve().then(() => pg.view()).then(
    (view) => { if (!thisLife.signal.aborted) content.replaceChildren(view); },
    (err) => { if (!thisLife.signal.aborted) content.replaceChildren(emptyState("Something went wrong", err.message)); });

  render(h("div", { class: "shell" },
    h("header", { class: "topbar" }, toggleNav, logo({ href: "/", "aria-label": "Better-YT home" }), searchForm, h("div", { class: "spacer" }), queueLink, account.role === "guest" ? null : bellButton(), avatar),
    h("div", { class: "body" }, sidebar, main)));
  refreshSidebar();
  window.scrollTo(0, 0);
}

// Links inside the app change pages without reloading.
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[href^='/']");
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || a.target || a.hasAttribute("download")) return;
  if (/^\/(auth|api|media)\//.test(a.getAttribute("href"))) return;
  if (!app.account) return;
  e.preventDefault();
  go(a.getAttribute("href"));
});
window.addEventListener("popstate", () => { if (app.account) shell(); });

async function start() {
  try {
    app.status = await api("GET", "/api/status");
  } catch {
    render(h("div", { class: "centered" }, h("p", { class: "error" }, "Can’t reach the Better-YT server. Check that it’s running, then reload.")));
    return;
  }
  app.account = app.status.account;
  if (!app.status.configured) return setupView();
  if (!app.account) return signInView();
  app.prefs = (await api("GET", "/api/preferences")).preferences;
  shell();
}

start();
