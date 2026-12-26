/* The download queue. */
import { h, api, app, busy, every } from "./ui.js";

export async function queueView() {
  const isAdmin = app.account.role === "admin";
  const wrap = h("div", { class: "queue" });
  const error = h("p", { class: "error", role: "alert" });
  const paused = h("p", { class: "notice", role: "status", hidden: true });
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
    status.textContent = !q.running ? "Stopped" : q.pausedReason ? "Paused" : q.current ? "Downloading" : q.waiting.length ? "Waiting between downloads" : "Idle";
    status.dataset.state = q.running && !q.pausedReason ? "on" : "off";
    paused.textContent = q.pausedReason || "";
    paused.hidden = !q.pausedReason;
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
        q.history.length ? h("button", { class: "btn", onClick: act(() => api("POST", "/api/downloads/clear", { what: "history" })) }, "Clear") : null) : "");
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
    error, paused,
    h("h2", null, "Up next"), upList,
    timing,
    historyHead, history);
  await refresh();
  every(1500, () => refresh().catch(() => {}));
  return wrap;
}
