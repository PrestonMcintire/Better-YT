/* Preferences (yours) and Server settings (the admin's). */
import { h, api, app, busy, emptyState, toast, dialog, toggleButton } from "./ui.js";
import { SB } from "./player.js";

const MODES = [["skip", "Skip automatically"], ["ask", "Ask (Enter skips)"], ["show", "Show on the seek bar"], ["off", "Off"]];

const section = (title, ...rows) => h("section", { class: "card settings-card" }, h("h2", null, title), rows);
const row = (label, hint, control) => h("div", { class: "row" }, h("span", { class: "row-text" }, label, hint ? h("small", null, hint) : null), control);

async function savePrefs(changes) {
  const { preferences } = await api("PUT", "/api/preferences", changes);
  app.prefs = preferences;
}

export async function preferencesView() {
  const p = app.prefs;

  // ---- account ----
  const name = h("input", { class: "input slim", value: app.account.name, "aria-label": "Your name" });
  const nameErr = h("span", { class: "error" });
  const nameBtn = h("button", { class: "btn" }, "Save");
  nameBtn.addEventListener("click", () => busy(nameBtn, nameErr, async () => {
    const { account } = await api("PUT", "/api/me", { name: name.value });
    app.account.name = account.name;
    toast("Name saved");
  }));
  const current = h("input", { class: "input slim", type: "password", autocomplete: "current-password", "aria-label": "Current password", placeholder: "Current password" });
  const next = h("input", { class: "input slim", type: "password", autocomplete: "new-password", "aria-label": "New password", placeholder: "New password" });
  const pwErr = h("span", { class: "error" });
  const pwBtn = h("button", { class: "btn" }, "Change password");
  pwBtn.addEventListener("click", () => busy(pwBtn, pwErr, async () => {
    await api("POST", "/api/me/password", { current: current.value, next: next.value });
    current.value = next.value = "";
    toast("Password changed. Other devices were signed out.");
  }));

  // ---- SponsorBlock ----
  const sbRows = Object.entries(SB).map(([key, info]) => {
    const sel = h("select", { class: "btn", "aria-label": `${info.name}: what to do` },
      MODES.filter(([m]) => key !== "poi_highlight" || m === "show" || m === "off")
        .map(([m, label]) => h("option", { value: m, selected: p.sponsorblock[key] === m }, key === "poi_highlight" && m === "show" ? "Show (H jumps to it)" : label)));
    sel.addEventListener("change", () => savePrefs({ sponsorblock: { ...app.prefs.sponsorblock, [key]: sel.value } }).catch((e) => toast(e.message)));
    const dot = h("span", { class: "sb-dot" });
    dot.style.background = info.color;
    return h("div", { class: "row" }, h("span", { class: "row-text sb-name" }, dot, info.name), sel);
  });

  const keys = [["Space or K", "Play or pause"], ["J / L", "Back or forward 10 seconds"], ["← / →", "Back or forward 5 seconds"], ["M", "Mute"], ["F", "Full screen"], ["0–9", "Jump to 0–90%"], ["Shift+N / Shift+P", "Next or previous in the queue"], ["Enter", "Skip the segment you’re asked about"], ["Backspace", "Undo the last skip"], ["H", "Jump to the highlight"]];

  return h("div", { class: "settings-page" },
    section("Account",
      row("Name", null, h("div", { class: "toolbar" }, name, nameBtn)), nameErr,
      row("Password", "Changing it signs you out everywhere else.", h("div", { class: "toolbar" }, current, next, pwBtn)), pwErr),
    section("Playback",
      row("Autoplay", "Play the next video when one ends.", toggleButton(p.autoplay, "Autoplay", (v) => savePrefs({ autoplay: v }))),
      row("Show comments", "Under videos that have saved comments.", toggleButton(p.showComments, "Show comments", (v) => savePrefs({ showComments: v })))),
    section("SponsorBlock", h("p", { class: "muted" }, "Segments come from the SponsorBlock community. Choose what happens to each kind."), sbRows),
    section("Sidebar", row("Order", "Drag items in the sidebar to reorder them.", h("button", { class: "btn", onClick: async () => { await savePrefs({ sidebarOrder: [] }); app.go(location.pathname, { replace: true }); } }, "Reset order"))),
    section("Keyboard shortcuts", h("dl", { class: "keys" }, keys.map(([k, what]) => [h("dt", null, h("kbd", null, k)), h("dd", null, what)]))));
}

// ---------------- server settings ----------------

const TABS = [["library", "Library"], ["import", "Import videos"], ["downloads", "Downloads"], ["network", "Network"], ["users", "Users"], ["system", "System"]];
const gb = (bytes) => (bytes == null ? "unknown" : bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)} TB` : `${(bytes / 1e9).toFixed(1)} GB`);

export async function serverSettingsView() {
  const tab = new URLSearchParams(location.search).get("tab") || "library";
  const nav = h("nav", { class: "settings-tabs", "aria-label": "Settings sections" },
    TABS.map(([key, label]) => h("a", { href: `/settings?tab=${key}`, "aria-current": key === tab ? "page" : null }, label)));
  const { settings: s } = await api("GET", "/api/settings");
  const put = async (changes) => Object.assign(s, (await api("PUT", "/api/settings", changes)).settings);
  const body = await (PANELS[tab] || PANELS.library)(s, put);
  return h("div", { class: "settings-layout" }, nav, h("div", { class: "settings-page" }, body));
}

const PANELS = {
  library(s, put) {
    const limit = h("select", { class: "btn", "aria-label": "Cache size limit" },
      [[50, "50 GB"], [100, "100 GB"], [200, "200 GB"], [500, "500 GB"], [null, "No limit"]].map(([v, l]) => h("option", { value: String(v), selected: s.cacheLimitGb === v }, l)));
    limit.addEventListener("change", () => put({ cacheLimitGb: limit.value === "null" ? null : Number(limit.value) }).then(() => toast("Saved"), (e) => toast(e.message)));
    return section("Library",
      row("Media folder", "Set when Better-YT is installed.", h("span", { class: "mono" }, s.system.mediaDir)),
      row("In the library", null, h("span", { class: "mono" }, `${s.system.videos} videos · ${s.system.channels} channels · ${gb(s.system.libraryBytes)}`)),
      row("Free space", null, h("span", { class: "mono" }, gb(s.system.freeBytes))),
      row("Cache size limit", "For videos that can be cleaned up. Automatic cleanup arrives in a later update; Watch later and kept videos never count.", limit));
  },
  import() {
    return section("Import videos", emptyState("Coming in the next step", "Put videos in the import folder and match them to YouTube here. This arrives in step 5, together with moving an old Better-YT library."));
  },
  downloads(s, put) {
    const quality = h("select", { class: "btn", "aria-label": "Download quality" }, ["1080p", "720p", "Best available"].map((q) => h("option", { selected: s.quality === q }, q)));
    quality.addEventListener("change", () => put({ quality: quality.value }).then(() => toast("Saved"), (e) => toast(e.message)));
    const comments = toggleButton(s.downloadComments, "Download comments", async (on) => {
      await put({ downloadComments: on });
      if (on || !s.system.commentFiles) return;
      const n = s.system.commentFiles;
      const del = await dialog("Delete saved comments too?", `${n} video${n === 1 ? " has" : "s have"} comments saved beside ${n === 1 ? "it" : "them"}. New downloads won’t save comments either way.`,
        [{ label: "Keep them", value: false }, { label: `Delete ${n} file${n === 1 ? "" : "s"}`, value: true, primary: true, danger: true }]);
      if (del) toast(`Deleted ${(await api("POST", "/api/settings/delete-comments", {})).removed} comment files`);
    });
    const delay = h("input", { class: "input small", type: "number", min: 0, value: s.queue.delaySeconds, "aria-label": "Wait between downloads, in seconds" });
    const jitter = h("input", { class: "input small", type: "number", min: 0, value: s.queue.jitterSeconds, "aria-label": "Random extra, in seconds" });
    const err = h("span", { class: "error" });
    const saveTiming = h("button", { class: "btn" }, "Save");
    saveTiming.addEventListener("click", () => busy(saveTiming, err, async () => { await put({ queue: { delaySeconds: Number(delay.value), jitterSeconds: Number(jitter.value) } }); toast("Saved"); }));
    return section("Downloads",
      row("Quality", "The highest quality downloaded. Lower saves space.", quality),
      row("Download comments", "Slower on popular videos. People can still hide comments in Preferences.", comments),
      row("Wait between downloads", "Pausing keeps the pattern from looking automated.", h("div", { class: "toolbar" }, h("label", { class: "field inline" }, "Seconds", delay), h("label", { class: "field inline" }, "± random", jitter), saveTiming)), err);
  },
  network(s, put) {
    const proxy = h("input", { class: "input slim wide", value: s.proxy, placeholder: "socks5://gluetun:1080", "aria-label": "Proxy address" });
    const err = h("span", { class: "error" });
    const save = h("button", { class: "btn" }, "Save");
    save.addEventListener("click", () => busy(save, err, async () => { await put({ proxy: proxy.value }); toast(proxy.value ? "YouTube traffic now goes through the proxy" : "Proxy turned off"); }));
    return section("Network",
      row("Proxy for YouTube", "Send downloads and lookups through a proxy, such as a Gluetun VPN container. Leave empty to connect directly.", h("div", { class: "toolbar" }, proxy, save)), err,
      row("Streaming with Invidious", "Playing videos without downloading them arrives in a later update.", h("span", { class: "mono" }, "Not available yet")));
  },
  async users() {
    const { users } = await api("GET", "/api/users");
    const err = h("p", { class: "error", role: "alert" });
    const reload = () => app.go(location.pathname + location.search, { replace: true });
    const act = (fn) => async () => { err.textContent = ""; try { await fn(); reload(); } catch (e) { err.textContent = e.message; } };
    const list = h("div", { class: "user-list" }, users.map((u) => {
      const role = h("select", { class: "btn", "aria-label": `Role for ${u.name}` }, ["admin", "member", "guest"].map((r) => h("option", { value: r, selected: u.role === r }, r[0].toUpperCase() + r.slice(1))));
      role.addEventListener("change", act(() => api("PUT", `/api/users/${u.id}`, { role: role.value })));
      const me = u.id === app.account.id;
      return h("div", { class: "user-row" },
        h("span", { class: "row-text" }, h("span", null, u.name, me ? " (you)" : "", u.status === "disabled" ? " · disabled" : ""), h("small", null, u.email)),
        h("div", { class: "toolbar" }, role,
          me ? null : h("button", { class: "btn", onClick: act(() => api("PUT", `/api/users/${u.id}`, { status: u.status === "active" ? "disabled" : "active" })) }, u.status === "active" ? "Disable" : "Enable"),
          h("button", { class: "btn", onClick: async () => {
            const pw = h("input", { class: "input", type: "password", autocomplete: "new-password", "aria-label": "New password", autofocus: true });
            if (!(await dialog(`New password for ${u.name}`, h("label", { class: "field" }, "Password (at least 8 characters)", pw), [{ label: "Cancel", value: false }, { label: "Set password", value: true, primary: true }]))) return;
            await act(() => api("PUT", `/api/users/${u.id}`, { password: pw.value }))();
          } }, "Set password"),
          me ? null : h("button", { class: "btn", onClick: async () => {
            if (await dialog(`Delete ${u.name}?`, "Their lists, progress and preferences are deleted. Videos they downloaded stay.", [{ label: "Cancel", value: false }, { label: "Delete", value: true, primary: true, danger: true }])) await act(() => api("DELETE", `/api/users/${u.id}`))();
          } }, "Delete")));
    }));
    const f = (label, name, type, extra = {}) => h("label", { class: "field" }, label, h("input", { class: "input", name, type, required: true, ...extra }));
    const addErr = h("p", { class: "error", role: "alert" });
    const addBtn = h("button", { class: "btn primary", type: "submit" }, "Add account");
    const form = h("form", { class: "add-user" },
      f("Name", "name", "text"), f("Email", "email", "email"), f("Password", "password", "password", { autocomplete: "new-password", minlength: 8 }),
      h("label", { class: "field" }, "Role", h("select", { class: "btn", name: "role" }, h("option", { value: "member" }, "Member"), h("option", { value: "guest" }, "Guest (can watch, can’t download)"), h("option", { value: "admin" }, "Admin"))),
      addBtn, addErr);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(form));
      busy(addBtn, addErr, async () => { await api("POST", "/api/users", d); toast(`Added ${d.name}`); reload(); });
    });
    return [section("Users", err, list), section("Add an account", form)];
  },
  system(s) {
    return section("System",
      row("Better-YT", null, h("span", { class: "mono" }, s.system.version)),
      row("Video downloader (yt-dlp)", null, h("span", { class: "mono" }, s.system.ytdlp || "unknown")),
      row("Data folder", null, h("span", { class: "mono" }, s.system.dataDir)),
      row("Media folder", null, h("span", { class: "mono" }, s.system.mediaDir)),
      row("Free space", null, h("span", { class: "mono" }, gb(s.system.freeBytes))));
  },
};
