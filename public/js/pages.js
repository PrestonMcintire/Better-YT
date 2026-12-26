/* Home, search, subscriptions, channel pages, and adding from a link. */
import { h, icon, api, app, busy, every, onPageEnd, pageAlive, duration, emptyState, chips, toast, dialog } from "./ui.js";
import { videoCard, channelChip } from "./cards.js";
import { clipCard } from "./clips.js";

const unfinished = (v) => v.progress && !v.progress.completed;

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
  onPageEnd(stopOverview);
  show(0);
  return [section, h("h2", { class: "row-head" }, "Also in progress"), row];
}

export async function homeView() {
  const [{ videos }, recs, followed] = await Promise.all([
    api("GET", "/api/library"),
    api("GET", "/api/recommendations?limit=30&count=1").catch(() => ({ videos: [], off: true, inAll: 0 })),
    api("GET", "/api/topics").catch(() => ({ topics: [], searchable: false })),
  ]);
  // Tabs come only from topics added as tabs; suggestion topics live in Preferences.
  let topics = recs.off || !followed.searchable ? [] : followed.topics.filter((t) => t.kind === "tab");
  const topicVideos = new Map();
  let suggested = recs.videos;
  if (!videos.length && !suggested.length) return emptyState("Nothing here yet", "Paste a YouTube link into the search box at the top to download your first video, or open a channel to subscribe.");
  const inProgress = videos.filter(unfinished).sort((a, b) => b.progress.at - a.progress.at).slice(0, 10);
  const grid = h("div", { class: "grid" });
  let filter = !videos.length ? "For you" : "All";
  // Finished videos only show under Watched, so All is what's left to see.
  // Downloaded is everything on the server, watched or not, with no suggestions.
  const FILTERS = { All: (v) => !v.progress?.completed, ...(recs.off ? {} : { "For you": null }), Downloaded: () => true, Unwatched: (v) => !v.progress, "In progress": unfinished, Watched: (v) => v.progress?.completed };
  const bar = h("div");

  // "Not interested" takes a video out of the recommendations, with an undo.
  const hiddenIds = new Set();
  // "Stop suggesting …" removes the topic a suggestion came from, with everything else it brought.
  const stopTopic = (v, item) => item(`Stop suggesting “${v.via.name}”`, "close", async () => {
    await api("DELETE", `/api/topics/${v.via.id}`);
    suggested = suggested.filter((x) => x.via?.id !== v.via.id);
    draw();
    toast(v.via.origin === "auto" ? `Removed “${v.via.name}”. It won’t be added again.` : `Removed “${v.via.name}” from your topics.`, { label: "Undo", run: async () => {
      await api("POST", "/api/topics", { name: v.via.name, kind: "general" });
      app.go(location.pathname, { replace: true });
    } });
  });
  // "Don't suggest from …" keeps a whole channel out of suggestions (undo in Preferences).
  const blockChannel = (v, item) => item(`Don’t suggest from ${v.channel}`, "close", async () => {
    await api("POST", "/api/recommendations/blocked", { channelId: v.channelId, name: v.channel });
    suggested = suggested.filter((x) => x.channelId !== v.channelId);
    for (const list of topicVideos.values()) for (const x of list) if (x.channelId === v.channelId) hiddenIds.add(x.id);
    draw();
    toast(`You won’t be suggested ${v.channel} again`, { label: "Undo", run: async () => {
      await api("DELETE", `/api/recommendations/blocked/${encodeURIComponent(v.channelId)}`);
      app.go(location.pathname, { replace: true });
    } });
  });
  const notInterested = (v) => (item) => [notInterestedItem(v, item), v.via ? stopTopic(v, item) : null,
    v.channelId && v.channel && !v.inLibrary ? blockChannel(v, item) : null];
  const notInterestedItem = (v, item) => item("Not interested", "close", async () => {
    await api("POST", `/api/recommendations/${v.id}/not-interested`, { channelId: v.channelId });
    hiddenIds.add(v.id);
    suggested = suggested.filter((x) => x.id !== v.id);
    draw();
    toast("You won’t see that one again", { label: "Undo", run: async () => {
      await api("POST", `/api/recommendations/${v.id}/not-interested`, { undo: true });
      hiddenIds.delete(v.id);
      if (!filter?.topic) suggested = [...suggested, v];
      draw();
    } });
  });
  const card = (v, reason = false) => videoCard(v, { reason, extra: v.recommended ? notInterested(v) : null });

  /** Library first, with a recommendation after every third video. */
  function mixed() {
    const extra = suggested.filter((r) => !r.inLibrary).slice(0, recs.inAll);
    if (!extra.length) return videos.filter(FILTERS.All);
    const out = [];
    let i = 0;
    for (const v of videos.filter(FILTERS.All)) {
      out.push(v);
      if (out.length % 4 === 3 && i < extra.length) out.push(extra[i++]);
    }
    return [...out, ...extra.slice(i)];
  }

  // ---- topics: a tab each, and a way to add one ----
  async function addTopic() {
    const input = h("input", { class: "input", placeholder: "Sirens, trains, woodworking…", maxlength: 60, "aria-label": "Topic" });
    const ok = await dialog("Add a topic tab", h("div", { class: "stack" },
      h("p", { class: "muted" }, "Better-YT searches YouTube for it and shows what it finds in its own tab here, refreshed every 4 hours. To mix a topic into your suggestions instead, add it in Preferences."), input),
      [{ label: "Cancel", value: false }, { label: "Add tab", value: true, primary: true }]);
    if (!ok || !input.value.trim()) return;
    try {
      const { topic } = await api("POST", "/api/topics", { name: input.value, kind: "tab" });
      if (!topics.some((t) => t.id === topic.id)) topics = [...topics, topic];
      filter = { topic };
      draw();
    } catch (err) { toast(err.message); }
  }
  async function drawTopic(topic) {
    const stop = h("button", { class: "btn slim" }, "Remove tab");
    stop.addEventListener("click", async () => {
      await api("DELETE", `/api/topics/${topic.id}`).catch((err) => toast(err.message));
      topics = topics.filter((t) => t.id !== topic.id);
      filter = "For you";
      draw();
    });
    const head = h("div", { class: "topic-head" }, h("h2", null, topic.name), h("span", { class: "mono" }), h("span", { class: "spacer" }), stop);
    grid.replaceChildren(h("p", { class: "muted" }, `Searching YouTube for “${topic.name}”…`));
    try {
      if (!topicVideos.has(topic.id)) topicVideos.set(topic.id, (await api("GET", `/api/topics/${topic.id}/videos`)).videos);
      if (filter?.topic?.id !== topic.id) return;
      const list = topicVideos.get(topic.id).filter((v) => !hiddenIds.has(v.id));
      head.children[1].textContent = `${list.length} video${list.length === 1 ? "" : "s"}`;
      grid.replaceChildren(head, ...(list.length ? list.map((v) => card(v)) : [h("p", { class: "muted" }, "Nothing new for this topic right now.")]));
    } catch (err) {
      grid.replaceChildren(head, h("p", { class: "error" }, err.message));
    }
  }

  // Big libraries are drawn a page at a time.
  const PAGE_SIZE = 120;
  let pageEnd = PAGE_SIZE;
  const moreRow = h("div", { class: "more-row" });
  function drawCards(list) {
    grid.replaceChildren(...list.slice(0, pageEnd).map((v) => card(v)));
    const left = list.length - pageEnd;
    moreRow.replaceChildren(...(left > 0 ? [h("button", { class: "btn", type: "button", onClick: () => { pageEnd += PAGE_SIZE; drawCards(list); } },
      `Show more videos (${left.toLocaleString()} more)`)] : []));
  }

  function draw() {
    moreRow.replaceChildren();
    const filterChip = (name) => h("button", { class: `chip${filter === name ? " on" : ""}`, "aria-pressed": String(filter === name), onClick: () => { filter = name; pageEnd = PAGE_SIZE; draw(); } }, name);
    const topicChip = (t) => {
      const on = filter?.topic?.id === t.id;
      return h("button", { class: `chip topic${on ? " on" : ""}`, "aria-pressed": String(on), title: `Videos about “${t.name}”`, onClick: () => { filter = { topic: t }; draw(); } }, h("span", { class: "hash" }, "#"), t.name);
    };
    const add = !recs.off && followed.searchable ? h("button", { class: "chip add", title: "Add a topic tab", onClick: addTopic }, icon("plus", 16), "Topic") : null;
    bar.replaceChildren(h("div", { class: "chips", role: "group", "aria-label": "Filter" }, Object.keys(FILTERS).map(filterChip), topics.map(topicChip), add));
    if (filter?.topic) { drawTopic(filter.topic); return; }
    if (filter === "For you") {
      grid.replaceChildren(...(suggested.length ? suggested.map((v) => card(v, true))
        : [h("p", { class: "muted" }, recs.refreshing ? "Looking for videos you might like… check back in a minute." : "Watch, like or subscribe to a few things and suggestions will show up here.")]));
      return;
    }
    const shown = filter === "All" ? mixed() : videos.filter(FILTERS[filter]);
    if (shown.length) return drawCards(shown);
    grid.replaceChildren(...([h("p", { class: "muted" }, filter === "All" && videos.length ? "You’ve watched everything here. Finished videos are under Watched." : filter === "Downloaded" ? "Nothing is downloaded yet. Paste a YouTube link into the search box to download a video." : "Nothing here.")]));
  }
  draw();
  return h("div", { class: "home" }, inProgress.length ? hero(inProgress) : null, bar, grid, moreRow);
}

export function subscribeButton(ch, onChange) {
  const btn = h("button", { class: `btn ${ch.subscribed ? "" : "primary"}`, "aria-pressed": String(Boolean(ch.subscribed)) }, ch.subscribed ? "Subscribed" : "Subscribe");
  const error = h("span", { class: "error" });
  if (app.account.role === "guest") return null;
  btn.addEventListener("click", () => busy(btn, error, async () => {
    if (ch.subscribed) await api("DELETE", `/api/subscriptions/${ch.id}`);
    else await api("POST", "/api/subscriptions", { channel: ch.id, mode: "new" });
    ch.subscribed = !ch.subscribed;
    btn.textContent = ch.subscribed ? "Subscribed" : "Subscribe";
    btn.className = `btn ${ch.subscribed ? "" : "primary"}`;
    btn.setAttribute("aria-pressed", String(ch.subscribed));
    app.refreshSidebar();
    onChange?.(ch);
  }));
  return h("span", { class: "toolbar" }, btn, error);
}

export async function searchView() {
  const params = new URLSearchParams(location.search);
  const q = params.get("q") || "";
  const where = params.get("where") === "youtube" ? "youtube" : "library";
  const tabs = chips(["On this server", "YouTube"], where === "youtube" ? "YouTube" : "On this server", (t) =>
    app.go(`/search?q=${encodeURIComponent(q)}${t === "YouTube" ? "&where=youtube" : ""}`), "Where to search");
  if (!q) return h("div", null, tabs, emptyState("Search your videos", "Type in the search box at the top. Switch to YouTube to search there."));
  const { results } = await api("GET", `/api/search?q=${encodeURIComponent(q)}&where=${where}`);
  const note = results.length ? null : emptyState(where === "youtube" ? "Nothing found on YouTube" : "Nothing on your server matches", where === "youtube" ? "Try different words." : "Try the YouTube tab.");
  return h("div", null, tabs, h("p", { class: "mono" }, `${results.length} result${results.length === 1 ? "" : "s"} for “${q}”`), note, h("div", { class: "grid" }, results.map((r) => videoCard(r))));
}

export async function subscriptionsView() {
  const { channels, feed } = await api("GET", "/api/subscriptions");
  if (!channels.length) return emptyState("No subscriptions yet", "Paste a channel link (or @handle) into the search box, or open a channel from a video, then press Subscribe.");
  return h("div", null,
    h("div", { class: "channel-row" }, channels.map(channelChip)),
    h("div", { class: "grid" }, feed.map((v) => videoCard(v))));
}

const KEEP_CHOICES = [[null, "Everything"], ["newest:1", "Only the newest"], ["newest:3", "Newest 3"], ["newest:5", "Newest 5"], ["newest:10", "Newest 10"], ["newest:20", "Newest 20"], ["newest:50", "Newest 50"], ["newest:100", "Newest 100"],
  ["days:7", "Downloaded in the last 7 days"], ["days:30", "Downloaded in the last 30 days"], ["days:90", "Downloaded in the last 90 days"], ["days:365", "Downloaded in the last year"]];

/** Admins: how many of a channel's videos stay on the server. */
function keepSetting(ch) {
  const pick = h("select", { class: "btn", "aria-label": "Keep on the server" },
    KEEP_CHOICES.map(([v, label]) => h("option", { value: String(v), selected: (ch.keepRule || null) === v }, label)));
  const note = h("span", { class: "muted" });
  pick.addEventListener("change", async () => {
    const rule = pick.value === "null" ? null : pick.value;
    try {
      const r = await api("PUT", `/api/channels/${ch.id}/keep`, { rule });
      ch.keepRule = r.rule;
      note.textContent = r.pending ? `${r.pending} video${r.pending === 1 ? "" : "s"} will be deleted in 24 hours. See Server settings → Library.` : "Saved";
    } catch (err) {
      pick.value = String(ch.keepRule || null);
      toast(err.message);
    }
  });
  return h("div", null,
    h("div", { class: "row" }, h("span", null, "Keep on the server"), pick),
    h("p", { class: "muted" }, "Older videos are deleted after a day’s notice. Anything in someone’s Saved, Watch later, Liked or playlists stays."),
    note);
}

export async function channelView(id) {
  const [data, { clips }] = await Promise.all([api("GET", `/api/channels/${encodeURIComponent(id)}`), api("GET", `/api/clips?channel=${encodeURIComponent(id)}`)]);
  const ch = data.channel;
  document.title = `${ch.name} · Better-YT`;
  let tab = "All";
  let query = "";
  const grid = h("div", { class: "grid" });
  const tabsWrap = h("div");
  const search = h("input", { class: "input slim", type: "search", "aria-label": "Search this channel", placeholder: "Search this channel" });

  // ---- more videos, and searching the whole channel (indexed on the server the first time) ----
  let listed = data.listed;
  let offset = Math.min(60, data.total);
  let more = data.more;
  let indexed = data.indexed;
  let total = data.total;
  let results = null; // whole-channel matches for the current search
  let searching = false;
  const status = h("p", { class: "muted channel-status" });
  const moreBtn = h("button", { class: "btn", type: "button" }, "Show more videos");
  const moreErr = h("p", { class: "error", role: "alert" });
  const countLine = h("span");
  const drawCount = () => { countLine.textContent = indexed ? ` · ${total.toLocaleString()} on YouTube` : ""; };
  const addListed = (videos) => {
    const have = new Set([...data.saved, ...listed].map((v) => v.id));
    listed = [...listed, ...videos.filter((v) => !have.has(v.id))];
  };
  moreBtn.addEventListener("click", () => busy(moreBtn, moreErr, async () => {
    if (!indexed) moreBtn.textContent = "Listing the whole channel…";
    try {
      const r = await api("GET", `/api/channels/${ch.id}/videos?offset=${offset}`);
      offset += r.videos.length;
      addListed(r.videos);
      ({ more, indexed, total } = r);
      drawCount();
      draw();
    } finally { moreBtn.textContent = "Show more videos"; }
  }));

  let searchTimer = 0;
  let searchSeq = 0;
  onPageEnd(() => clearTimeout(searchTimer));
  search.addEventListener("input", () => {
    query = search.value.trim().toLowerCase();
    results = null;
    clearTimeout(searchTimer);
    draw();
    if (!query || tab === "Clips" || tab === "Downloaded") return;
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      searching = true;
      draw();
      try {
        const r = await api("GET", `/api/channels/${ch.id}/search?q=${encodeURIComponent(query)}`);
        if (seq !== searchSeq) return;
        results = r.videos;
        indexed = r.indexed;
        total = r.total;
        drawCount();
      } catch (err) {
        if (seq === searchSeq) toast(err.message);
      } finally {
        if (seq === searchSeq) { searching = false; draw(); }
      }
    }, 350);
  });
  const about = h("p", { class: "desc" }, ch.description || "No description.");
  const settings = h("div", { class: "card", hidden: true });
  const mode = h("select", { class: "btn", "aria-label": "What to download from this channel" },
    [["new", "Download new uploads"], ["all", "Download the whole channel"], ["none", "Don’t download, just follow"]]
      .filter(([v]) => v !== "all" || ch.mode === "all").map(([v, label]) => h("option", { value: v, selected: ch.mode === v }, label)));
  const modeErr = h("span", { class: "error" });
  mode.addEventListener("change", () => api("PUT", `/api/subscriptions/${ch.id}`, { mode: mode.value }).then(() => (modeErr.textContent = ""), (e) => (modeErr.textContent = e.message)));
  const keepRow = app.account.role === "admin" ? keepSetting(ch) : null;
  const drawSettings = () => settings.replaceChildren(h("h2", null, "Channel settings"),
    ch.subscribed ? h("div", { class: "row" }, h("span", null, "What to download"), mode) : h("p", { class: "muted" }, "Subscribe to choose what gets downloaded from this channel."), modeErr, keepRow);
  drawSettings();
  const cog = h("button", { class: "icon-btn round", "aria-label": "Channel settings", "aria-expanded": "false" }, icon("cog"));
  cog.addEventListener("click", () => { settings.hidden = !settings.hidden; cog.setAttribute("aria-expanded", String(!settings.hidden)); });
  const refreshBtn = h("button", { class: "btn" }, "Refresh");
  const refreshNote = h("span", { class: "mono" });
  refreshBtn.addEventListener("click", () => busy(refreshBtn, refreshNote, async () => {
    const r = await api("POST", `/api/channels/${ch.id}/refresh`, {});
    refreshNote.textContent = r.fresh ? `${r.fresh} new` : "Up to date";
    const alive = pageAlive();
    setTimeout(() => { if (alive()) app.go(location.pathname, { replace: true }); }, 800);
  }));

  function draw() {
    tabsWrap.replaceChildren(chips(["All", "Downloaded", ...(clips.length ? ["Clips"] : []), "About"], tab, (t) => { tab = t; draw(); }, "Channel tabs"));
    about.hidden = tab !== "About";
    search.hidden = tab === "About";
    grid.hidden = tab === "About";
    if (tab === "Clips") {
      const shownClips = clips.filter((c) => !query || c.title.toLowerCase().includes(query));
      grid.replaceChildren(...(shownClips.length ? shownClips.map(clipCard) : [h("p", { class: "muted" }, `No clips match “${search.value}”.`)]));
      return;
    }
    const list = tab === "Downloaded" ? data.saved : [...data.saved, ...listed];
    let shown = list.filter((v) => !query || v.title.toLowerCase().includes(query));
    // Whole-channel matches join what's already on the page.
    if (query && results && tab === "All") {
      const have = new Set(shown.map((v) => v.id));
      shown = [...shown, ...results.filter((v) => !have.has(v.id))];
    }
    status.textContent = query && tab === "All"
      ? (searching ? (indexed ? `Searching all ${total.toLocaleString()} videos…` : "Listing the whole channel so all of it can be searched. Big channels take a minute…")
        : results ? `${shown.length} match${shown.length === 1 ? "" : "es"} in all ${total.toLocaleString()} videos of this channel` : "")
      : "";
    moreBtn.hidden = tab !== "All" || Boolean(query) || !more;
    grid.replaceChildren(...(shown.length ? shown.map((v) => videoCard(v)) : [h("p", { class: "muted" }, query ? (searching ? "" : `No videos match “${search.value}”.`) : tab === "Downloaded" ? "Nothing downloaded from this channel yet." : "No videos listed yet.")]));
  }
  drawCount();
  draw();
  const banner = h("div", { class: "banner" });
  if (ch.banner) banner.style.backgroundImage = `url("${ch.banner}")`;
  return h("div", { class: "channel" }, banner,
    h("div", { class: "channel-head" },
      h("span", { class: "avatar-lg" }, ch.avatar ? h("img", { src: ch.avatar, alt: "" }) : ch.name[0].toUpperCase()),
      h("div", { class: "channel-name" }, h("h1", null, ch.name), h("span", { class: "mono" }, [ch.handle, `${data.saved.length} downloaded`].filter(Boolean).join(" · "), countLine)),
      subscribeButton(ch, () => { mode.value = "new"; drawSettings(); }), cog, refreshBtn, refreshNote),
    settings,
    h("div", { class: "toolbar" }, tabsWrap, h("span", { class: "spacer" }), search),
    status, grid, h("div", { class: "more-row" }, moreBtn, moreErr), about);
}

export async function addView() {
  const text = new URLSearchParams(location.search).get("link") || "";
  const box = h("div", { class: "card add-card" });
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
  const download = h("button", { class: "btn primary" }, info.kind === "video" ? "Download" : `Download all ${items.length}`);
  download.addEventListener("click", () => busy(download, error, async () => {
    const r = await api("POST", "/api/downloads", { items, storage: keep.value });
    done.replaceChildren(`Added ${r.added} to the queue${r.skipped ? `, ${r.skipped} already saved or queued` : ""}. `, h("a", { href: "/queue" }, "Open the queue"));
    download.disabled = true;
  }));
  let actions = h("div", { class: "toolbar" }, keep, download);

  if (info.kind === "channel") {
    const modeSel = h("select", { class: "btn", "aria-label": "What to download" }, h("option", { value: "new" }, "Download new uploads"), h("option", { value: "none" }, "Don’t download, just follow"));
    const subBtn = h("button", { class: "btn primary" }, "Subscribe");
    subBtn.addEventListener("click", () => busy(subBtn, error, async () => {
      const r = await api("POST", "/api/subscriptions", { channel: text, mode: modeSel.value });
      app.refreshSidebar();
      app.go(`/channel/${r.channel.id}`);
    }));
    download.className = "btn";
    actions = [h("div", { class: "toolbar" }, modeSel, subBtn), h("details", null, h("summary", { class: "muted" }, "Or download everything listed now"), h("div", { class: "toolbar" }, keep, download))];
  }

  if (info.kind === "playlist") {
    const how = h("select", { class: "btn", "aria-label": "What to do with the playlist" },
      h("option", { value: "download" }, `Save it and download all ${items.length}`), h("option", { value: "list" }, "Save the list only"));
    const add = h("button", { class: "btn primary" }, "Add playlist");
    add.addEventListener("click", () => busy(add, error, async () => {
      const r = await api("POST", "/api/lists/import", { link: text, download: how.value === "download" });
      app.refreshSidebar();
      app.go(`/playlist/${r.list.id}`);
    }));
    actions = h("div", { class: "toolbar" }, how, add);
  }

  if (info.kind === "video") {
    box.classList.add("add-video");
    const side = info.inLibrary
      ? h("div", { class: "toolbar" }, h("a", { class: "btn primary", href: `/watch/${info.id}` }, "Watch"), h("span", { class: "muted" }, "Already in your library"))
      : actions;
    box.append(videoPreview(info.id, side, (v) => { items[0].title = v.title; }), error, done);
    return box;
  }

  const heading = `${info.kind === "playlist" ? "Playlist" : "Channel"}: ${info.title || info.id}`;
  box.append(
    h("h2", null, heading),
    h("ul", { class: "mini-list" }, info.entries.slice(0, 8).map((e) => h("li", null, e.title)), info.entries.length > 8 ? h("li", { class: "muted" }, `and ${info.entries.length - 8} more`) : null),
    info.inLibrary ? h("p", null, "Already in your library. ", h("a", { href: `/watch/${info.id}` }, "Watch it")) : actions,
    error, done);
  return box;
}

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/** Thumbnail, title, channel and description for one YouTube video, filled in once YouTube answers. */
function videoPreview(id, actions, onInfo) {
  const thumb = h("img", { src: `/media/yt-thumb/${id}`, alt: "" });
  thumb.addEventListener("error", () => thumb.remove(), { once: true });
  const length = h("span", { class: "time" });
  length.hidden = true;
  const title = h("h2", { class: "add-title" }, h("span", { class: "skeleton" }), h("span", { class: "skeleton short" }));
  const meta = h("p", { class: "add-meta" }, h("span", { class: "skeleton tiny" }));
  const about = h("div", { class: "add-about" });
  about.hidden = true;
  const wrap = h("div", { class: "add-preview", "aria-busy": "true" },
    h("div", { class: "add-thumb" }, thumb, length),
    h("div", { class: "add-info" }, title, meta, actions),
    about);

  api("GET", `/api/videos/${id}/preview`).then(({ video: v }) => {
    onInfo(v);
    wrap.removeAttribute("aria-busy");
    title.replaceChildren(v.title);
    if (v.duration) { length.textContent = duration(v.duration); length.hidden = false; }
    const bits = [v.views != null ? `${compact.format(v.views)} views` : null,
      v.uploadDate ? new Date(`${v.uploadDate}T12:00:00`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : null].filter(Boolean);
    meta.replaceChildren(...[v.channel ? h("strong", null, v.channel) : null, bits.join(" · ")].filter(Boolean));
    if (!v.description) return;
    const desc = h("p", { class: "add-desc" }, v.description);
    const more = h("button", { class: "link-btn", type: "button" }, "Show more");
    more.hidden = true;
    more.addEventListener("click", () => {
      const open = desc.classList.toggle("open");
      more.textContent = open ? "Show less" : "Show more";
    });
    about.replaceChildren(desc, more);
    about.hidden = false;
    requestAnimationFrame(() => { more.hidden = desc.scrollHeight <= desc.clientHeight + 2; });
  }, (err) => {
    wrap.removeAttribute("aria-busy");
    title.replaceChildren("YouTube video");
    meta.replaceChildren(h("span", { class: "mono" }, `Video ID ${id}`), h("span", { class: "error" }, err.message));
  });
  return wrap;
}
