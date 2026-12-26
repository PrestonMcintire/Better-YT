/* Preferences (yours) and Server settings (the admin's). */
import { h, icon, api, app, busy, every, pageAlive, toast, dialog, toggleButton, chips } from "./ui.js";
import { SB } from "./player.js";

const MODES = [["skip", "Skip automatically"], ["ask", "Ask (Enter skips)"], ["show", "Show on the seek bar"], ["off", "Off"]];

const section = (title, ...rows) => h("section", { class: "card settings-card" }, h("h2", null, title), rows);
const row = (label, hint, control) => h("div", { class: "row" }, h("span", { class: "row-text" }, label, hint ? h("small", null, hint) : null), control);

async function savePrefs(changes) {
  const { preferences } = await api("PUT", "/api/preferences", changes);
  app.prefs = preferences;
}

/**
 * A list shown as chips, with a status on the header line and an Add box
 * under it. `chip(item, redraw)` draws one; `add(text)` returns the new item;
 * `count(items)` says how many there are, in words.
 */
function chipList({ label, hint, items, placeholder, addLabel = "Add", chip, add, count }) {
  const list = h("div", { class: "chip-list" });
  const status = h("span", { class: "list-status" });
  const input = h("input", { class: "input slim", placeholder, maxlength: 200, "aria-label": placeholder });
  const addBtn = h("button", { class: "btn", type: "button" }, icon("plus", 16), addLabel);
  const err = h("span", { class: "error" });
  const draw = () => {
    list.replaceChildren(...items.map((it) => chip(it, { draw, drop: () => { items = items.filter((x) => x !== it); draw(); } })));
    list.hidden = !items.length;
    status.replaceChildren(items.length ? count(items)
      : h("button", { class: "link-btn muted", type: "button", onClick: () => input.focus() }, "None yet — add one"));
  };
  addBtn.addEventListener("click", () => busy(addBtn, err, async () => {
    if (!input.value.trim()) return input.focus();
    const it = await add(input.value);
    items = [...items.filter((x) => x.id !== it.id), it];
    input.value = "";
    draw();
  }));
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addBtn.click(); } });
  draw();
  return h("div", { class: "chips-row" },
    h("div", { class: "chips-head" }, h("span", { class: "row-text" }, label, hint ? h("small", null, hint) : null), status),
    list, h("div", { class: "toolbar list-add" }, input, addBtn), err);
}

/** One chip: name, optional badges, then its controls. */
const chipTag = ({ name, paused = false, badges = [], controls = [] }) =>
  h("span", { class: `chip-tag${paused ? " paused" : ""}` },
    h("span", { class: "chip-name" }, name),
    ...badges.map((b) => h("span", { class: "auto-tag" }, b)),
    ...controls);

const chipBtn = (ic, label, run) => h("button", { class: "icon-btn tiny", type: "button", "aria-label": label, title: label, onClick: async () => {
  try { await run(); } catch (e) { toast(e.message); }
} }, icon(ic, 14));

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Suggestion topics: pausable, some added automatically. */
function topicsList(all) {
  return chipList({
    label: "Topics",
    hint: "Each is searched on YouTube every 4 hours and its videos are mixed into For you and All. Pause one to stop it for now.",
    items: all.filter((t) => t.kind === "general"),
    placeholder: "Add a topic, like Sirens",
    add: async (name) => (await api("POST", "/api/topics", { name, kind: "general" })).topic,
    count: (items) => {
      const paused = items.filter((t) => !t.on).length;
      return plural(items.length, "topic") + (paused ? ` · ${paused} paused` : "");
    },
    chip: (t, { draw, drop }) => chipTag({
      name: t.name, paused: !t.on,
      badges: [t.origin === "auto" ? "auto" : null, t.on ? null : "paused"].filter(Boolean),
      controls: [
        chipBtn(t.on ? "pause" : "play", t.on ? `Pause ${t.name}` : `Use ${t.name} again`, async () => {
          Object.assign(t, (await api("PUT", `/api/topics/${t.id}`, { on: !t.on })).topic);
          draw();
        }),
        chipBtn("close", t.origin === "auto" ? `Remove ${t.name} (it won’t be added again)` : `Remove ${t.name}`, async () => {
          await api("DELETE", `/api/topics/${t.id}`);
          drop();
        }),
      ],
    }),
  });
}

/** Topics that get their own tab on Home. */
function tabsList(all) {
  return chipList({
    label: "Tabs on Home",
    hint: "Each gets its own tab on Home with everything YouTube finds for it. Only you add these; they aren’t mixed into suggestions.",
    items: all.filter((t) => t.kind === "tab"),
    placeholder: "Add a tab, like Trains",
    add: async (name) => (await api("POST", "/api/topics", { name, kind: "tab" })).topic,
    count: (items) => plural(items.length, "tab"),
    chip: (t, { drop }) => chipTag({
      name: `#${t.name}`,
      controls: [chipBtn("close", `Remove the ${t.name} tab`, async () => { await api("DELETE", `/api/topics/${t.id}`); drop(); })],
    }),
  });
}

/** Channels kept out of suggestions; × lets one back in. */
async function blockedList() {
  const { channels } = await api("GET", "/api/recommendations/blocked").catch(() => ({ channels: [] }));
  return chipList({
    label: "Channels not suggested",
    hint: "Their videos never show up in suggestions. Add one here or with “Don’t suggest from …” in a suggestion’s ⋯ menu.",
    items: channels,
    placeholder: "Channel link, @handle or name",
    addLabel: "Add channel",
    add: async (text) => (await api("POST", "/api/recommendations/blocked", { text })).channel,
    count: (items) => plural(items.length, "channel"),
    chip: (c, { drop }) => chipTag({
      name: c.name,
      controls: [chipBtn("close", `Suggest ${c.name} again`, async () => {
        await api("DELETE", `/api/recommendations/blocked/${encodeURIComponent(c.id)}`);
        drop();
      })],
    }),
  });
}

const group = (heading, ...rows) => h("div", { class: "rec-group" }, heading ? h("p", { class: "muted small-heading" }, heading) : null, ...rows);

/** Preferences → Suggestions: on/off, where they come from, topics, tabs, blocked channels, how many in All. */
async function suggestionsSection(p) {
  const server = await api("GET", "/api/recommendations/settings").catch(() => ({ enabled: true, topics: true }));
  if (!server.enabled) return section("Suggestions", h("p", { class: "muted" }, "An admin has turned suggestions off on this server."));
  const sources = { ...p.recsSources };
  const source = (key, label, hint) => row(label, hint, toggleButton(sources[key], label, async (on) => {
    sources[key] = on;
    await savePrefs({ recsSources: { ...sources } });
  }));
  const topicsOff = h("p", { class: "muted" }, "An admin has turned topic searches off on this server, so topics and tabs aren’t used.");
  const { topics } = server.topics ? await api("GET", "/api/topics") : { topics: [] };

  const amount = h("select", { class: "btn", "aria-label": "Suggestions shown in All" },
    [["none", "None"], ["few", "4 of 30"], ["some", "8 of 30"], ["many", "16 of 30"]].map(([v, l]) => h("option", { value: v, selected: p.recsInAll === v }, l)));
  amount.addEventListener("change", () => savePrefs({ recsInAll: amount.value }).catch((e) => toast(e.message)));

  const details = h("div", { class: "sub-rows" },
    group("Suggest videos from", h("div", { class: "indent" },
      source("subscribed", "Channels I subscribe to", "New uploads from your subscriptions."),
      source("watched", "Channels I watch", "More from channels you finish videos from, even ones you don’t subscribe to."),
      source("server", "Videos on this server", "Unwatched videos already downloaded here, and channels other people on this server follow."))),
    server.topics
      ? group(null, topicsList(topics),
        source("topics", "Add topics automatically", "From words that keep coming up in what you watch and like. They’re marked “auto”; remove one and it won’t come back."))
      : group("Topics", topicsOff),
    server.topics ? group(null, tabsList(topics)) : null,
    group(null, await blockedList()),
    group(null, row("Suggestions shown in All", "Mixed in among your videos on Home. For you always shows all of them, up to 30.", amount)));
  const setOn = (on) => { details.inert = !on; details.classList.toggle("dimmed", !on); };
  setOn(p.recommendations);
  return section("Suggestions",
    row("Suggest videos", "Suggestions on Home, in For you and All, worked out on this server from what you watch, like and subscribe to. Turn this off to hide them completely.",
      toggleButton(p.recommendations, "Suggest videos", async (on) => { await savePrefs({ recommendations: on }); setOn(on); })),
    details);
}

export async function preferencesView() {
  const p = app.prefs;
  const said = new URLSearchParams(location.search).get("sso");
  if (said) {
    history.replaceState(null, "", "/preferences");
    toast({ linked: "Single sign-on is linked to your account.", taken: "That sign-on identity already belongs to another account.", failed: "Linking didn’t work. Try again." }[said] || "");
  }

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
      row("Show comments", "Saved comments, or the top comments from YouTube for videos that aren’t downloaded.", toggleButton(p.showComments, "Show comments", (v) => savePrefs({ showComments: v }))),
      row("Show dislikes", "Estimates from Return YouTube Dislike, since YouTube hides the real number. Your server asks that service about each video you open.", toggleButton(p.dislikes, "Show dislikes", (v) => savePrefs({ dislikes: v })))),
    await suggestionsSection(p),
    section("SponsorBlock", h("p", { class: "muted" }, "Segments come from the SponsorBlock community. Choose what happens to each kind."), sbRows),
    await signInSection(),
    myDataSection(),
    section("Sidebar", row("Order", "Drag items in the sidebar to reorder them.", h("button", { class: "btn", onClick: async () => { await savePrefs({ sidebarOrder: [] }); app.go(location.pathname, { replace: true }); } }, "Reset order"))),
    section("Keyboard shortcuts", h("dl", { class: "keys" }, keys.map(([k, what]) => [h("dt", null, h("kbd", null, k)), h("dd", null, what)]))));
}

// ---------------- server settings ----------------

const TABS = [["library", "Library"], ["import", "Import videos"], ["downloads", "Downloads"], ["network", "Network"], ["users", "Users"], ["signin", "Sign-in"], ["system", "System"]];
const gb = (bytes) => (bytes == null ? "unknown" : bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)} TB` : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0, bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`);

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
  async library(s, put) {
    const limit = h("select", { class: "btn", "aria-label": "Cache size limit" },
      [[50, "50 GB"], [100, "100 GB"], [200, "200 GB"], [500, "500 GB"], [null, "No limit"]].map(([v, l]) => h("option", { value: String(v), selected: s.cacheLimitGb === v }, l)));
    limit.addEventListener("change", () => put({ cacheLimitGb: limit.value === "null" ? null : Number(limit.value) })
      .then(() => api("POST", "/api/cleanup/run", {})).then(() => app.go(location.pathname + location.search, { replace: true }), (e) => toast(e.message)));
    const { maxSeconds } = await api("GET", "/api/clips/limits");
    const clipMax = h("select", { class: "btn", "aria-label": "Longest clip" },
      [[30, "30 seconds"], [60, "1 minute"], [90, "1½ minutes"], [120, "2 minutes"], [180, "3 minutes"], [300, "5 minutes"], [600, "10 minutes"]]
        .map(([v, l]) => h("option", { value: String(v), selected: maxSeconds === v }, l)));
    clipMax.addEventListener("change", () => api("PUT", "/api/clips/settings", { maxSeconds: Number(clipMax.value) }).then(() => toast("Saved"), (e) => toast(e.message)));
    return [section("Library",
      row("Media folder", "Set when Better-YT is installed.", h("span", { class: "mono" }, s.system.mediaDir)),
      row("In the library", null, h("span", { class: "mono" }, `${s.system.videos} videos · ${s.system.channels} channels · ${gb(s.system.libraryBytes)}`)),
      row("Free space", null, h("span", { class: "mono" }, gb(s.system.freeBytes))),
      row("Cache size limit", "For videos from “Download and play” or marked “Can be cleaned up”. When it’s full, the least recently used are deleted after a day’s notice. Kept videos don’t count, and anything in someone’s Saved, Watch later, Liked or playlists is never deleted. To limit what a channel keeps, use the channel’s settings.", limit),
      row("Longest clip", "How long a clip anyone can make may be. Clips are saved as their own files and never cleaned up.", clipMax)),
    section("Suggestions",
      row("Suggestions", "Suggested videos on Home for everyone. Off hides them on every account and stops all background YouTube searches for them.", toggleButton(s.recsEnabled, "Suggestions", (on) => put({ recsEnabled: on }))),
      row("Topic searches", "Lets topics search YouTube, both the ones people add and the automatic ones. Off keeps suggestions but sends no search words to YouTube.", toggleButton(s.recsTopics, "Topic searches", (on) => put({ recsTopics: on })))),
      await cleanupSection()];
  },
  import: importPanel,
  async downloads(s, put) {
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
    return [section("Downloads",
      row("Quality", "The highest quality downloaded. Lower saves space.", quality),
      row("Download comments", "Slower on popular videos. People can still hide comments in Preferences.", comments),
      row("Wait between downloads", "Pausing keeps the pattern from looking automated.", h("div", { class: "toolbar" }, h("label", { class: "field inline" }, "Seconds", delay), h("label", { class: "field inline" }, "± random", jitter), saveTiming)), err),
      await ytdlpSection(), await cookiesSection()];
  },
  async network(s, put) {
    const proxy = h("input", { class: "input slim wide", value: s.proxy, placeholder: "socks5://gluetun:1080", "aria-label": "Proxy address" });
    const err = h("span", { class: "error" });
    const save = h("button", { class: "btn" }, "Save");
    save.addEventListener("click", () => busy(save, err, async () => { await put({ proxy: proxy.value }); toast(proxy.value ? "YouTube traffic now goes through the proxy" : "Proxy turned off"); }));
    return [section("Network",
      row("Proxy for YouTube", "Send downloads and lookups through a proxy, such as a Gluetun VPN container. Leave empty to connect directly.", h("div", { class: "toolbar" }, proxy, save)), err),
      await streamingSection()];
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
        h("span", { class: "row-text" },
          h("span", null, u.name, me ? " (you)" : "", u.status === "pending" ? h("span", { class: "tag warn" }, "Waiting for approval") : null, u.status === "disabled" ? h("span", { class: "tag" }, "Turned off") : null, u.sso ? h("span", { class: "tag" }, "SSO") : null),
          h("small", null, u.email)),
        h("div", { class: "toolbar" },
          u.status === "pending" ? h("button", { class: "btn primary", onClick: act(() => api("PUT", `/api/users/${u.id}`, { status: "active" })) }, "Approve") : null,
          u.status === "pending" && u.sso ? h("button", { class: "btn", onClick: async () => {
            const others = users.filter((x) => x.id !== u.id && !x.sso && x.status !== "pending");
            if (!others.length) return toast("There’s no other account to link it to.");
            const pick = h("select", { class: "btn", "aria-label": "Account to link to" }, others.map((x) => h("option", { value: x.id }, `${x.name} (${x.email})`)));
            if (await dialog("Link to an existing account", h("div", { class: "edit-import" }, h("p", { class: "muted" }, `${u.name} signed in with single sign-on. Link that sign-on to an account that already exists here; the waiting account goes away.`), pick), [{ label: "Cancel", value: false }, { label: "Link", value: true, primary: true }])) {
              await act(() => api("POST", `/api/users/${u.id}/link`, { to: Number(pick.value) }))();
            }
          } }, "Link to…") : null,
          role,
          u.sso && u.status !== "pending" && u.hasPassword ? h("button", { class: "btn", onClick: act(() => api("DELETE", `/api/users/${u.id}/sso`)) }, "Unlink SSO") : null,
          me || u.status === "pending" ? null : h("button", { class: "btn", onClick: act(() => api("PUT", `/api/users/${u.id}`, { status: u.status === "active" ? "disabled" : "active" })) }, u.status === "active" ? "Turn off" : "Turn on"),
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
  signin: signInPanel,
  async system(s) {
    return [await updatesSection(), await backupsSection(), restoreSection(), section("System",
      row("Better-YT", null, h("span", { class: "mono" }, s.system.version)),
      row("Video downloader (yt-dlp)", null, h("span", { class: "mono" }, s.system.ytdlp || "unknown")),
      row("Data folder", null, h("span", { class: "mono" }, s.system.dataDir)),
      row("Media folder", null, h("span", { class: "mono" }, s.system.mediaDir)),
      row("Free space", null, h("span", { class: "mono" }, gb(s.system.freeBytes))))];
  },
};

// ---------------- importing ----------------

const STATUS = { "needs-id": "Needs a YouTube ID", lookup: "Looking up on YouTube…", ready: "Ready", failed: "Needs details", done: "Imported", skipped: "Skipped" };
const GROUPS = [["Needs attention", ["needs-id", "failed"]], ["Ready", ["ready", "lookup"]], ["Imported", ["done"]], ["Skipped", ["skipped"]]];

async function importPanel() {
  let st = await api("GET", "/api/import");
  let group = (st.counts["needs-id"] || 0) + (st.counts.failed || 0) ? "Needs attention" : "Ready";
  const wrap = h("div", { class: "settings-page" });
  const err = h("p", { class: "error", role: "alert" });

  // ---- source: the import folder, or (once, for moving from 1.x) an old data folder ----
  const where = h("input", { class: "input slim wide mono", value: st.folder, placeholder: st.folder, "aria-label": "Folder to import from" });
  const scan = h("button", { class: "btn" }, "Scan");
  const note = h("p", { class: "mono" });
  const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
  scan.addEventListener("click", () => busy(scan, err, async () => {
    const r = await api("POST", "/api/import/scan", { path: where.value });
    note.textContent = r.kind === "old"
      ? `Better-YT 1.x: ${plural(r.found, "video")}${r.missing ? ` (${r.missing} missing their file)` : ""}, ${plural(r.playlists, "playlist")}, ${plural(r.subscriptions, "subscription")}, ${plural(r.accounts, "account")}${r.clips ? ` and ${plural(r.clips, "clip")}` : ""}. Lists, subscriptions, accounts and clips come over after the videos.`
      : `${plural(r.found, "video")} found.`;
    if (r.kind === "old") group = "Ready";
    await refresh();
  }));

  const sources = [
    section("Import videos",
      h("p", { class: "muted" }, "Put video files in the import folder, then scan it. Each video needs its YouTube ID, in the file name like “Title [dQw4w9WgXcQ].mp4” or in yt-dlp’s .info.json beside it; the rest is looked up. Subfolders become playlists, and imported files move out of the folder. A Better-YT 1.x data folder can be scanned here too."),
      h("div", { class: "toolbar import-source" }, where, scan), note),
  ];

  // ---- review ----
  const review = h("section", { class: "card settings-card" });
  async function editRow(r) {
    const id = h("input", { class: "input", value: r.videoId || "", placeholder: "dQw4w9WgXcQ or a YouTube link", "aria-label": "YouTube ID or link", autofocus: true });
    const title = h("input", { class: "input", value: r.title || "", "aria-label": "Title" });
    const known = st.channels.some((c) => c.id === r.channelId);
    const channel = h("select", { class: "btn", "aria-label": "Channel" },
      h("option", { value: "" }, "Choose a channel…"),
      st.channels.map((c) => h("option", { value: c.id, selected: c.id === r.channelId }, c.name)),
      h("option", { value: "other", selected: Boolean(r.channelId && !known) }, "Another channel…"));
    const otherName = h("input", { class: "input", value: known ? "" : r.channel || "", placeholder: "Channel name", "aria-label": "Channel name" });
    const otherId = h("input", { class: "input", value: known ? "" : r.channelId || "", placeholder: "UC… (24 characters, from the channel’s link)", "aria-label": "Channel ID" });
    const other = h("div", { class: "field-pair", hidden: channel.value !== "other" }, otherName, otherId);
    channel.addEventListener("change", () => { other.hidden = channel.value !== "other"; });
    const date = h("input", { class: "input", type: "date", value: r.uploadDate ? `${r.uploadDate.slice(0, 4)}-${r.uploadDate.slice(4, 6)}-${r.uploadDate.slice(6)}` : "", "aria-label": "Upload date" });
    const body = h("div", { class: "edit-import" },
      h("p", { class: "mono" }, r.file),
      h("label", { class: "field" }, "YouTube ID or link", id),
      h("p", { class: "muted small" }, "Changing the ID looks the video up again. If YouTube no longer has it, fill in the rest by hand."),
      h("label", { class: "field" }, "Title", title),
      h("label", { class: "field" }, "Channel", channel), other,
      h("label", { class: "field" }, "Upload date", date));
    if (!(await dialog("Video details", body, [{ label: "Cancel", value: false }, { label: "Save", value: true, primary: true }]))) return;
    const changes = {};
    if (id.value.trim() && id.value.trim() !== (r.videoId || "")) changes.videoId = id.value.trim();
    if (title.value.trim() !== (r.title || "")) changes.title = title.value;
    const chId = channel.value === "other" ? otherId.value.trim() : channel.value;
    if (chId && chId !== r.channelId) { changes.channelId = chId; changes.channel = channel.value === "other" ? otherName.value : undefined; }
    if (date.value) changes.uploadDate = date.value;
    if (!Object.keys(changes).length) return;
    try { await api("PUT", `/api/import/${r.id}`, changes); await refresh(); } catch (e) { toast(e.message); }
  }

  function drawReview() {
    const job = st.job;
    const counts = Object.fromEntries(GROUPS.map(([g, sts]) => [g, sts.reduce((n, k) => n + (st.counts[k] || 0), 0)]));
    if (!st.rows.length) return review.replaceChildren(h("h2", null, "Review"), h("p", { class: "muted" }, "Nothing scanned yet."));
    const ready = st.counts.ready || 0;
    const hasOld = st.rows.some((r) => r.source === "old" && r.status === "ready");
    const mode = h("select", { class: "btn", "aria-label": "Copy or move the old files" },
      h("option", { value: "copy" }, "Copy files (the old library stays as it is)"), h("option", { value: "move" }, "Move files (faster, no extra space)"));
    const run = h("button", { class: "btn primary" }, `Import ${ready} video${ready === 1 ? "" : "s"}`);
    run.addEventListener("click", () => busy(run, err, async () => { await api("POST", "/api/import/run", { mode: mode.value }); await refresh(); }));
    let bar = null;
    if (job.running) {
      const fill = h("span", { class: "fill" });
      fill.style.width = `${(100 * (job.done + job.failed)) / Math.max(1, job.total)}%`;
      bar = h("div", { class: "import-progress" }, h("span", null, `Importing ${job.done + job.failed + 1} of ${job.total}: ${job.current || ""}`), h("span", { class: "bar" }, fill));
    } else if (job.finishedAt) {
      bar = h("p", { class: job.failed ? "error" : "ok" }, `Imported ${job.done} video${job.done === 1 ? "" : "s"}${job.failed ? `; ${job.failed} failed (see Needs attention)` : ""}. `, job.note || "");
    }
    const shown = st.rows.filter((r) => GROUPS.find(([g]) => g === group)[1].includes(r.status));
    review.replaceChildren(...[
      h("div", { class: "section-head" }, h("h2", null, "Review"),
        h("div", { class: "toolbar" },
          (st.counts.failed || 0) && st.rows.some((r) => r.status === "failed" && r.videoId) ? h("button", { class: "btn", onClick: () => api("POST", "/api/import/retry", {}).then(refresh) }, "Look up again") : null,
          counts.Imported ? h("button", { class: "btn", onClick: () => api("POST", "/api/import/clear", {}).then(refresh) }, "Clear imported") : null)),
      bar,
      ready && !job.running ? h("div", { class: "toolbar" }, hasOld ? mode : null, run) : null,
      st.looking ? h("p", { class: "mono" }, `Looking up ${st.counts.lookup || 0} on YouTube…`) : null,
      chips(GROUPS.map(([g]) => g), group, (g) => { group = g; drawReview(); }, "Show"),
      h("div", { class: "import-rows" }, shown.length ? shown.slice(0, 500).map((r) => h("div", { class: "import-row" },
        h("span", { class: "row-text" },
          h("span", null, r.title || r.file),
          h("small", null, [r.channel, r.videoId, r.playlist ? `→ ${r.playlist}` : null].filter(Boolean).join(" · ")),
          h("small", { class: "mono" }, r.file),
          r.status !== "ready" && r.status !== "done" ? h("small", { class: r.status === "failed" || r.status === "needs-id" ? "error" : "" }, r.error || STATUS[r.status]) : null),
        r.status === "done" ? h("a", { class: "btn", href: `/watch/${r.videoId}` }, "Watch") : h("div", { class: "toolbar" },
          r.status === "skipped" ? h("button", { class: "btn", onClick: () => api("POST", `/api/import/${r.id}/unskip`, {}).then(refresh) }, "Don’t skip")
            : [h("button", { class: "btn", onClick: () => editRow(r) }, r.status === "needs-id" ? "Add ID" : "Edit"),
              h("button", { class: "btn", onClick: () => api("POST", `/api/import/${r.id}/skip`, {}).then(refresh) }, "Skip")])))
        : [h("p", { class: "muted" }, "Nothing here.")]),
      shown.length > 500 ? h("p", { class: "mono" }, `Showing 500 of ${shown.length}.`) : null,
    ].filter(Boolean));
  }

  async function refresh() {
    st = await api("GET", "/api/import");
    drawReview();
  }
  drawReview();
  every(1500, () => { if (st.looking || st.job.running) refresh().catch(() => {}); });
  wrap.append(...sources, err, review);
  return wrap;
}

// ---------------- sign-in, backups, updates ----------------

const PART_NAMES = { settings: "Server settings and kept videos", accounts: "Accounts", lists: "Lists and playlists", progress: "Watch progress", subscriptions: "Subscriptions", preferences: "Preferences, topics and blocked channels" };

function saveFile(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = h("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function pickFile() {
  return new Promise((resolve) => {
    const input = h("input", { type: "file", accept: "application/json,.json", hidden: true });
    input.addEventListener("change", async () => {
      const f = input.files[0];
      input.remove();
      if (!f) return resolve(null);
      try { resolve({ name: f.name, data: JSON.parse(await f.text()) }); } catch { toast("That file isn’t a Better-YT export."); resolve(null); }
    });
    document.body.append(input);
    input.click();
  });
}

const today = () => new Date().toISOString().slice(0, 10);

async function signInSection() {
  const me = await api("GET", "/api/me/sign-in");
  const rows = [];
  if (me.sso.enabled) {
    rows.push(row("Single sign-on", me.linked ? "Your account is linked. You can sign in with the sign-on button." : "Link your account to sign in with the sign-on button.",
      me.linked
        ? h("button", { class: "btn", onClick: async () => {
          try { await api("DELETE", "/api/me/sso"); toast("Unlinked"); app.go("/preferences", { replace: true }); } catch (e) { toast(e.message); }
        } }, "Unlink")
        : h("a", { class: "btn", href: "/auth/sso/start?mode=link", onClick: (e) => { e.stopPropagation(); } }, "Link")));
  }
  rows.push(row("Recovery key", me.hasRecoveryKey ? "You have a recovery key. Making a new one replaces it." : "Gets you in if single sign-on or your password stops working. Each key works once.",
    h("button", { class: "btn", onClick: async () => {
      if (me.hasRecoveryKey && !(await dialog("Make a new recovery key?", "Your current key will stop working.", [{ label: "Cancel", value: false }, { label: "Make a new key", value: true, primary: true }]))) return;
      try {
        const { key } = await api("POST", "/api/me/recovery-key", {});
        await dialog("Your recovery key", h("div", { class: "edit-import" }, h("p", { class: "muted" }, "Write it down or keep it in a password manager. It won’t be shown again."), h("p", { class: "path key" }, key)), [{ label: "I’ve saved it", value: true, primary: true }]);
        app.go("/preferences", { replace: true });
      } catch (e) { toast(e.message); }
    } }, me.hasRecoveryKey ? "Make a new key" : "Make a key")));
  return section("Signing in", ...rows);
}

function myDataSection() {
  return section("My data",
    row("Export", "Your lists, playlists, watch progress, subscriptions, preferences, topics and blocked channels, as a file. Videos aren’t included.",
      h("button", { class: "btn", onClick: async () => { try { saveFile(`better-yt-my-data-${today()}.json`, await api("GET", "/api/me/export")); } catch (e) { toast(e.message); } } }, "Export")),
    row("Import", "Adds what’s in a file you exported, here or on another Better-YT. Nothing is removed.",
      h("button", { class: "btn", onClick: async () => {
        const f = await pickFile();
        if (!f) return;
        try {
          const { restored } = await api("POST", "/api/me/import", { file: f.data });
          toast(`Imported: ${Object.entries(restored).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing new"}`);
        } catch (e) { toast(e.message); }
      } }, "Import…")));
}

async function signInPanel() {
  const st = await api("GET", "/api/sso");
  const c = st.sso;
  const err = h("p", { class: "error", role: "alert" });
  const input = (label, key, extra = {}) => h("label", { class: "field" }, label, h("input", { class: "input", name: key, value: c[key] || "", ...extra }));
  const copy = h("button", { class: "btn", onClick: async () => { try { await navigator.clipboard.writeText(st.redirectUri); toast("Copied"); } catch { toast("Select the address and copy it."); } } }, "Copy");
  const form = h("form", { class: "add-user" },
    input("Issuer address", "issuer", { placeholder: "https://auth.example.com/application/o/better-yt/" }),
    input("Client ID", "clientId"),
    input("Client secret", "clientSecret", { type: "password", value: "", placeholder: c.hasSecret ? "Saved; type to replace" : "", autocomplete: "off" }),
    input("Button text", "label"),
    input("Scopes", "scopes"));
  const save = h("button", { class: "btn primary" }, "Save");
  save.addEventListener("click", () => busy(save, err, async () => {
    const d = Object.fromEntries(new FormData(form));
    if (!d.clientSecret) delete d.clientSecret;
    await api("PUT", "/api/sso", d);
    toast("Saved");
    app.go(location.pathname + location.search, { replace: true });
  }));
  const set = (changes) => api("PUT", "/api/sso", changes).then(() => app.go(location.pathname + location.search, { replace: true }));
  const t = st.lastTest;
  const testResult = t ? h("p", { class: t.ok ? "ok" : "error" }, t.ok
    ? `It works: signed in as ${t.name || t.email || t.subject}${t.email ? ` (${t.email})` : ""}. ${t.linkedTo ? `Linked to ${t.linkedTo}.` : "Not linked to any account yet."}`
    : `It didn’t work: ${t.error}`) : null;
  return [
    section("1. Give your provider this address",
      h("p", { class: "muted" }, "In Authentik, Authelia, Keycloak, Google or another OpenID Connect provider, make an application and set its redirect (callback) address to:"),
      h("div", { class: "toolbar" }, h("span", { class: "path grow" }, st.redirectUri), copy),
      h("p", { class: "muted small" }, "It must match exactly, including http or https. If Better-YT is behind a reverse proxy, open this page through the proxy's address.")),
    section("2. Fill in what the provider gave you", form, err, h("div", { class: "toolbar" }, save)),
    section("3. Test and turn on",
      row("Test", "Signs in at the provider and shows who came back, without changing anything.", h("a", { class: "btn", href: "/auth/sso/start?mode=test", onClick: (e) => e.stopPropagation() }, "Test sign-in")),
      testResult,
      row("Sign-on button", "Shows the button on the sign-in page. New people who sign in this way wait for you to approve them under Users.",
        toggleButton(c.enabled, "Show the sign-on button", (on) => set({ enabled: on }))),
      row("Single sign-on only", st.adminSignedIn
        ? "Turns off password sign-in. Recovery keys still work, and BYT_FORCE_PASSWORD_LOGIN=1 on the server turns passwords back on."
        : "Available after an admin has signed in with single sign-on, so you can’t lock yourself out. Link your account in Preferences, then sign in with the button.",
        st.adminSignedIn ? toggleButton(c.ssoOnly, "Single sign-on only", (on) => set({ ssoOnly: on })) : h("span", { class: "mono" }, "Not yet")),
      st.forcePassword ? h("p", { class: "notice" }, "BYT_FORCE_PASSWORD_LOGIN=1 is set, so passwords work even with single sign-on only.") : null),
  ];
}

async function updatesSection() {
  const u = await api("GET", "/api/updates");
  const reload = () => app.go(location.pathname + location.search, { replace: true });
  const checkBtn = h("button", { class: "btn" }, "Check now");
  const err = h("span", { class: "error" });
  checkBtn.addEventListener("click", () => busy(checkBtn, err, async () => { await api("POST", "/api/updates/check", {}); reload(); }));
  const helper = u.helper ? h("p", { class: u.helper.state === "failed" ? "error" : "mono" }, `Last update: ${u.helper.message} (${new Date(u.helper.at).toLocaleString()})`) : null;
  let status;
  if (u.request) {
    status = [h("p", { class: "notice" }, `Waiting for the update helper to install ${u.request.version}. The database was backed up first (${u.request.backup}). On the server, run scripts/update.sh, or let its cron job pick it up.`),
      h("button", { class: "btn", onClick: () => api("DELETE", "/api/updates/apply").then(reload) }, "Cancel")];
  } else if (u.available) {
    const install = h("button", { class: "btn primary" }, `Install ${u.latest}`);
    install.addEventListener("click", async () => {
      if (!(await dialog(`Install ${u.latest}?`, "Better-YT backs up its database, then asks the update helper on the server to install the new version and restart. If it doesn’t start, the helper goes back to this version and database.", [{ label: "Cancel", value: false }, { label: "Install", value: true, primary: true }]))) return;
      try { await api("POST", "/api/updates/apply", {}); reload(); } catch (e) { toast(e.message); }
    });
    status = [h("p", { class: "ok" }, `${u.latest} is available.`), u.notes ? h("details", { class: "desc" }, h("summary", null, "What’s new"), h("p", null, u.notes)) : null, h("div", { class: "toolbar" }, install)];
  } else {
    status = u.error && !u.latest ? null : h("p", { class: "muted" }, u.latest ? "You’re up to date." : "No release found yet.");
  }
  return section("Updates",
    row("This version", null, h("span", { class: "mono" }, u.current)),
    row("Latest release", u.checkedAt ? `Checked ${new Date(u.checkedAt).toLocaleString()} from github.com/${u.repo}` : `Checked twice a day from github.com/${u.repo}`, h("div", { class: "toolbar" }, h("span", { class: "mono" }, u.latest || "—"), checkBtn)),
    u.error ? h("p", { class: "error" }, `Couldn’t check: ${u.error}`) : null, err,
    status,
    row("Update overnight", "Lets the update helper install new releases automatically between 2 and 5 am.", toggleButton(u.autoUpdate, "Update overnight", (on) => api("PUT", "/api/updates/settings", { autoUpdate: on }))),
    helper);
}

async function backupsSection() {
  const { backups } = await api("GET", "/api/backups");
  const reload = () => app.go(location.pathname + location.search, { replace: true });
  const KIND = { auto: "Daily", manual: "Made by hand", "pre-update": "Before an update", "pre-restore": "Before a restore" };
  const now = h("button", { class: "btn" }, "Back up now");
  const err = h("span", { class: "error" });
  now.addEventListener("click", () => busy(now, err, async () => { await api("POST", "/api/backups", {}); toast("Backed up"); reload(); }));
  return section("Database backups",
    h("p", { class: "muted" }, "A copy of Better-YT’s database is made every day (the last 7 are kept) and before every update. Videos aren’t included: the media folder is their master copy. To put one back, stop Better-YT and run: node src/cli.js restore <name>"),
    h("div", { class: "toolbar" }, now, err),
    h("div", { class: "user-list" }, backups.length ? backups.map((b) => h("div", { class: "user-row" },
      h("span", { class: "row-text" }, h("span", null, new Date(b.at).toLocaleString()), h("small", { class: "mono" }, `${KIND[b.kind] || b.kind} · ${(b.bytes / 1e6).toFixed(1)} MB · ${b.name}`)),
      h("div", { class: "toolbar" },
        h("a", { class: "btn", href: `/api/backups/${encodeURIComponent(b.name)}`, download: b.name }, "Download"),
        h("button", { class: "btn", onClick: async () => {
          if (await dialog("Delete this backup?", b.name, [{ label: "Cancel", value: false }, { label: "Delete", value: true, primary: true, danger: true }])) { await api("DELETE", `/api/backups/${encodeURIComponent(b.name)}`); reload(); }
        } }, "Delete"))))
      : [h("p", { class: "muted" }, "No backups yet. The first daily one is made shortly after Better-YT starts.")]));
}

function restoreSection() {
  const boxes = (prefix) => Object.entries(PART_NAMES).map(([k, label]) => h("label", { class: "check-row" }, h("input", { type: "checkbox", name: `${prefix}-${k}`, value: k, checked: true }), h("span", null, label)));
  const chosen = (el, prefix) => [...el.querySelectorAll(`input[name^="${prefix}-"]:checked`)].map((i) => i.value);

  const exportBox = h("div", { class: "check-list two" }, boxes("ex"));
  const pass = h("input", { class: "input slim wide", type: "password", autocomplete: "new-password", placeholder: "Optional, at least 8 characters", "aria-label": "Passphrase for passwords and secrets" });
  const exErr = h("span", { class: "error" });
  const exBtn = h("button", { class: "btn primary" }, "Export");
  exBtn.addEventListener("click", () => busy(exBtn, exErr, async () => {
    const data = await api("POST", "/api/export", { parts: chosen(exportBox, "ex"), passphrase: pass.value });
    saveFile(`better-yt-export-${today()}.json`, data);
  }));

  const reBox = h("div", { class: "check-list two" }, boxes("re"));
  const mode = h("select", { class: "btn", "aria-label": "Merge or replace" }, h("option", { value: "merge" }, "Merge: add what’s missing"), h("option", { value: "replace" }, "Replace: clear the chosen parts first"));
  const rePass = h("input", { class: "input slim wide", type: "password", autocomplete: "off", placeholder: "Only if the file was locked", "aria-label": "Passphrase of the file" });
  const reErr = h("span", { class: "error" });
  const reBtn = h("button", { class: "btn" }, "Choose a file and restore…");
  reBtn.addEventListener("click", () => busy(reBtn, reErr, async () => {
    const f = await pickFile();
    if (!f) return;
    const parts = chosen(reBox, "re");
    if (mode.value === "replace") {
      if (!(await dialog("Replace data?", `The chosen parts (${parts.map((p) => PART_NAMES[p]).join(", ")}) are cleared and replaced with what’s in ${f.name}. Accounts are only ever added, never removed. The database is backed up first.`, [{ label: "Cancel", value: false }, { label: "Continue", value: true, primary: true, danger: true }]))) return;
      if (!(await dialog("Are you sure?", "This can only be undone by restoring the backup made just before it.", [{ label: "Cancel", value: false }, { label: "Replace", value: true, primary: true, danger: true }]))) return;
    }
    const r = await api("POST", "/api/export/restore", { file: f.data, parts, mode: mode.value, passphrase: rePass.value });
    toast(`Restored: ${Object.entries(r.restored).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing new"}${r.backup ? `. Backup: ${r.backup}` : ""}`);
  }));

  return section("Backup and restore",
    h("p", { class: "muted" }, "Save Better-YT’s settings and everyone’s data as a file, to keep or to move to another server. Video files aren’t included."),
    h("h3", null, "Export"), exportBox,
    row("Passphrase", "Passwords, recovery keys and secrets (the proxy and sign-on secret) are only included when you set one. Keep it safe: it can’t be recovered.", pass),
    h("div", { class: "toolbar" }, exBtn, exErr),
    h("h3", null, "Restore"), reBox,
    h("div", { class: "toolbar" }, mode, rePass), h("div", { class: "toolbar" }, reBtn, reErr));
}

// ---------------- yt-dlp, cookies, cleanup ----------------

const reloadPage = () => app.go(location.pathname + location.search, { replace: true });

async function ytdlpSection() {
  const y = await api("GET", "/api/ytdlp");
  const channel = h("select", { class: "btn", "aria-label": "yt-dlp release channel" },
    h("option", { value: "stable", selected: y.channel === "stable" }, "Stable"), h("option", { value: "nightly", selected: y.channel === "nightly" }, "Nightly (YouTube fixes first)"));
  channel.addEventListener("change", () => api("PUT", "/api/ytdlp/settings", { channel: channel.value }).then(() => toast("Saved"), (e) => toast(e.message)));
  const update = h("button", { class: "btn" }, y.updating ? "Updating…" : "Update now");
  update.disabled = y.updating;
  const err = h("span", { class: "error" });
  update.addEventListener("click", () => busy(update, err, async () => {
    await api("POST", "/api/ytdlp/update", {});
    update.textContent = "Updating…";
    const alive = pageAlive();
    for (let i = 0; i < 120 && alive(); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const st = await api("GET", "/api/ytdlp");
      if (!st.updating) { toast(st.last?.result || "Done"); return reloadPage(); }
    }
  }));
  const where = { env: "set by YTDLP_PATH", data: "installed by Better-YT", system: "found on the system" }[y.source];
  return section("Video downloader (yt-dlp)",
    h("p", { class: "muted" }, "YouTube changes often and yt-dlp keeps up within days, so Better-YT installs it itself and keeps it current."),
    row("Version", y.version ? `${where} · ${y.path}` : y.checking ? "Checking…" : "Not installed yet. Better-YT installs it shortly after starting.", h("div", { class: "toolbar" }, h("span", { class: "mono" }, y.version || (y.checking ? "…" : "—")), update)),
    err,
    y.error ? h("p", { class: "error" }, `Last update failed: ${y.error}`) : y.last ? h("p", { class: "mono" }, y.last.result) : null,
    y.source === "env" ? h("p", { class: "notice" }, "YTDLP_PATH is set, so that copy is used and updates installed here wait until it’s removed.") : null,
    row("Release channel", "Try nightly when downloads fail with errors that a fresh yt-dlp fixes.", channel),
    row("Update automatically", "Checks once a day.", toggleButton(y.autoUpdate, "Update yt-dlp automatically", (on) => api("PUT", "/api/ytdlp/settings", { autoUpdate: on }))));
}

async function cookiesSection() {
  const c = await api("GET", "/api/cookies");
  const upload = h("button", { class: "btn" }, c.saved ? "Replace…" : "Upload cookies.txt…");
  const err = h("span", { class: "error" });
  upload.addEventListener("click", () => {
    const input = h("input", { type: "file", accept: ".txt,text/plain", hidden: true });
    input.addEventListener("change", () => busy(upload, err, async () => {
      const f = input.files[0];
      input.remove();
      if (!f) return;
      await api("PUT", "/api/cookies", { text: await f.text() });
      toast("Cookies saved");
      reloadPage();
    }));
    document.body.append(input);
    input.click();
  });
  const remove = c.saved ? h("button", { class: "btn", onClick: async () => {
    if (await dialog("Remove the cookies?", "Downloads go back to not being signed in.", [{ label: "Cancel", value: false }, { label: "Remove", value: true, primary: true, danger: true }])) { await api("DELETE", "/api/cookies"); reloadPage(); }
  } }, "Remove") : null;
  return section("YouTube cookies",
    h("p", { class: "muted" }, "When YouTube asks to “confirm you’re not a bot”, downloads need cookies from a signed-in browser. Export them as cookies.txt with an extension such as “Get cookies.txt LOCALLY”. Use a spare Google account: YouTube can limit accounts that download a lot. The file stays on the server, isn’t shown again, and isn’t part of export files."),
    row("Cookies", c.saved ? `${c.youtube} YouTube cookie${c.youtube === 1 ? "" : "s"}, saved ${new Date(c.at).toLocaleString()}` : "None. Downloads aren’t signed in.", h("div", { class: "toolbar" }, upload, remove)),
    err);
}

const keepLabel = (rule) => {
  const [kind, n] = String(rule).split(":");
  return kind === "newest" ? `newest ${n}` : n === "365" ? "last year" : `last ${n} days`;
};

async function cleanupSection() {
  const c = await api("GET", "/api/cleanup");
  const used = c.limitBytes ? `${gb(c.cacheBytes)} of ${gb(c.limitBytes)}` : `${gb(c.cacheBytes)} (no limit)`;
  const fill = h("span", { class: "fill" });
  if (c.limitBytes) fill.style.width = `${Math.min(100, (100 * c.cacheBytes) / c.limitBytes)}%`;
  const left = (t) => { const hrs = Math.max(0, Math.round((t - Date.now()) / 3600000)); return hrs < 1 ? "within the hour" : `in ${hrs} h`; };
  return section("Cleanable videos",
    c.paused ? h("p", { class: "notice", role: "status" }, c.paused) : null,
    row("Used", `${c.cacheVideos} cleanable video${c.cacheVideos === 1 ? "" : "s"}. Kept videos use ${gb(c.keptBytes)} and never count.`, h("span", { class: "mono" }, used)),
    c.limitBytes ? h("span", { class: "bar" }, fill) : null,
    h("h3", null, `Pending deletion · ${c.pending.length}`),
    c.pending.length ? h("div", { class: "user-list" }, c.pending.map((p) => h("div", { class: "user-row" },
      h("a", { class: "list-link", href: `/watch/${p.id}` },
        h("span", { class: "thumb small-thumb" }, h("img", { src: p.thumb, alt: "", loading: "lazy" })),
        h("span", { class: "row-text" }, h("span", null, p.title), h("small", null, `${p.channel} · ${gb(p.bytes)} · ${p.reason === "channel" ? `over the channel’s limit (${keepLabel(p.rule)})` : "cache full"} · deleted ${left(p.deleteAt)}`))),
      h("div", { class: "toolbar" },
        h("button", { class: "btn", onClick: () => api("POST", `/api/cleanup/${p.id}/keep`, {}).then(reloadPage) }, "Keep"),
        h("button", { class: "btn", onClick: async () => {
          if (await dialog("Delete it now?", `${p.title} and its files are deleted.`, [{ label: "Cancel", value: false }, { label: "Delete", value: true, primary: true, danger: true }])) { await api("POST", `/api/cleanup/${p.id}/delete`, {}); reloadPage(); }
        } }, "Delete now")))))
      : h("p", { class: "muted" }, "Nothing. Videos show here a day before they’re deleted: the least recently used when the cache is over its limit, and older ones from channels set to keep only some (in each channel’s settings). Watching one puts it off; Keep saves it for good."));
}

async function streamingSection() {
  const c = await api("GET", "/api/invidious");
  const url = h("input", { class: "input slim wide", value: c.url, placeholder: "http://invidious:3000", "aria-label": "Invidious address" });
  const result = h("p", { class: "mono" });
  const err = h("span", { class: "error" });
  const test = h("button", { class: "btn" }, "Test");
  test.addEventListener("click", () => busy(test, err, async () => {
    result.textContent = "Testing…";
    result.className = "mono";
    const r = await api("POST", "/api/invidious/test", { url: url.value });
    result.textContent = r.ok ? `Invidious answered${r.version ? ` (version ${r.version})` : ""}.` : `It didn’t work: ${r.error}`;
    result.className = r.ok ? "ok" : "error";
  }));
  const save = h("button", { class: "btn" }, "Save");
  save.addEventListener("click", () => busy(save, err, async () => { await api("PUT", "/api/invidious", { url: url.value }); toast("Saved"); }));
  return section("Streaming with Invidious",
    h("p", { class: "muted" }, "Play videos that aren’t on your server straight away, without downloading them. It needs your own Invidious with invidious-companion; start them with the “streaming” profile in docker-compose.yml (see the README). Better-YT only talks to this address. Streams are usually 360p, sometimes 720p; download a video for full quality. If streaming fails, the video page offers the download instead."),
    row("Invidious address", "As Better-YT reaches it. In the same Docker Compose file this is http://invidious:3000.", h("div", { class: "toolbar" }, url, test, save)),
    result, err,
    row("Stream videos that aren’t downloaded", "Needs the address above. Turn off to always download first.",
      toggleButton(c.enabled, "Stream videos that aren’t downloaded", async (on) => {
        await api("PUT", "/api/invidious", { url: url.value, enabled: on });
      })));
}
