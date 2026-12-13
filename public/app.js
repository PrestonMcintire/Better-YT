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
  const PAGES = {
    "/": { title: "Home", empty: "Nothing here yet", text: "Downloading videos arrives in the next part of the build. Once it does, paste a YouTube link into the search box to save your first video." },
    "/subscriptions": { title: "Subscriptions", empty: "No subscriptions yet", text: "Channels you subscribe to will appear here." },
    "/watch-later": { title: "Watch later", empty: "Nothing saved for later", text: "Videos here are never deleted by cleanup." },
    "/liked": { title: "Liked", empty: "No liked videos yet", text: "Videos you like will appear here." },
    "/playlists": { title: "Playlists", empty: "No playlists yet", text: "Your playlists will appear here." },
    "/clips": { title: "Clips", empty: "No clips yet", text: "Clips you cut from videos will appear here." },
    "/queue": { title: "Queue", empty: "Nothing downloading", text: "Downloads and their progress will appear here." },
    "/preferences": { title: "Preferences", empty: "Coming soon", text: "Your personal settings arrive in a later part of the build." },
    "/settings": { title: "Server settings", empty: "Coming soon", text: "Server settings arrive in a later part of the build.", admin: true },
  };

  function menuButton(button, buildMenu) {
    const wrap = h("div", { class: "menu-wrap" }, button);
    let menu = null;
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
    document.addEventListener("byt:close-menus", close);
    document.addEventListener("click", (e) => { if (menu && !wrap.contains(e.target)) close(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
    return wrap;
  }

  function go(path) {
    if (location.pathname !== path) history.pushState(null, "", path);
    shell();
  }

  function shell() {
    const account = state.account;
    const isAdmin = account.role === "admin";
    let path = location.pathname;
    if (!PAGES[path] || (PAGES[path].admin && !isAdmin)) path = "/";
    const page = PAGES[path];
    document.title = `${page.title} · Better-YT`;

    const collapsed = localStorage.getItem("byt.sidebar") === "collapsed";
    const sidebar = h("nav", { class: `sidebar${collapsed ? " collapsed" : ""}`, "aria-label": "Main" },
      NAV.map((n) => h("a", { class: "nav-link", href: n.path, "aria-current": n.path === path ? "page" : null, title: n.label }, icon(n.icon), h("span", { class: "label" }, n.label))),
      h("div", { class: "side-heading" }, "Channels"),
      h("p", { class: "side-empty" }, "Channels you subscribe to appear here."),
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
        h("button", { role: "menuitem", onClick: async () => { close(); await api("POST", "/api/auth/sign-out", {}); state.account = null; history.replaceState(null, "", "/"); start(); } }, "Sign out")));

    const search = h("input", { class: "search", type: "search", "aria-label": "Search", placeholder: "Search or paste a link", disabled: true, title: "Search arrives in a later part of the build" });

    const main = h("main", { class: "main", id: "main" },
      h("div", { class: "page-head" }, h("h1", null, page.title)),
      h("div", { class: "empty" }, h("h2", null, page.empty), h("p", { class: "muted" }, page.text)));

    render(h("div", { class: "shell" },
      h("header", { class: "topbar" }, toggleNav, logo({ href: "/", "aria-label": "Better-YT home" }), search, h("div", { class: "spacer" }),
        h("a", { class: "icon-btn", href: "/queue", "aria-label": "Download queue", title: "Download queue" }, icon("queue")), bell, avatar),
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
