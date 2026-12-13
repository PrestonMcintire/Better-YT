/**
 * Turn raw yt-dlp / ffmpeg / network stderr into something a person can read.
 *
 * A failed download otherwise dumps the full command line, every warning and
 * the whole stack onto the screen. The raw text still matters for debugging, so
 * nothing is discarded — it is just demoted behind a summary.
 *
 * `retryable` mirrors the classification in ytdlp-options.js: transient
 * conditions (rate limits, bot checks, network blips) are worth retrying;
 * "this video is private" never is.
 */

/**
 * Ordered — first match wins, so specific patterns precede general ones.
 * `bot` before `rateLimit` matters: a bot-check body can also mention 429.
 *
 * @type {Array<{
 *   category: string,
 *   test: RegExp,
 *   message: string,
 *   retryable: boolean,
 * }>}
 */
const ERROR_PATTERNS = [
  {
    // Ahead of bot-check: an expired jar often triggers the bot wall too, and
    // "your cookies are stale" is the actionable half of that.
    category: "cookies",
    test: /cookies? (are|is) no longer valid|cookies?.{0,40}(expired|invalid|rotated)/i,
    message:
      "Your YouTube cookies have expired or are no longer valid. Export a fresh cookies.txt and upload it in Settings.",
    retryable: false,
  },
  {
    category: "bot-check",
    test: /sign in to confirm you.?re not a bot|confirm you.?re not a bot/i,
    message:
      "YouTube is asking for sign-in verification. Retrying automatically — if it keeps happening, add a cookies.txt in Settings.",
    retryable: true,
  },
  {
    category: "age-restricted",
    test: /age.?restricted|sign in to confirm your age/i,
    message:
      "This video is age-restricted and needs a signed-in cookies.txt in Settings.",
    retryable: false,
  },
  {
    category: "members-only",
    test: /members.?only|available for (registered|premium)/i,
    message:
      "This is a members-only video and needs a signed-in cookies.txt in Settings.",
    retryable: false,
  },
  {
    category: "rate-limit",
    test: /http error 429|\b429\b|too many requests|rate[-\s]?limit/i,
    message:
      "YouTube is rate-limiting requests right now. This usually resolves on its own — retrying automatically.",
    retryable: true,
  },
  {
    category: "private",
    test: /private video|this video is private/i,
    message: "This video is private.",
    retryable: false,
  },
  {
    category: "removed",
    test: /has been removed|account associated .* (has been )?terminated|removed for violating/i,
    message: "This video was removed from YouTube.",
    retryable: false,
  },
  {
    category: "premiere",
    test: /premieres in|live event will begin|this live event/i,
    message: "This video hasn't premiered yet.",
    retryable: false,
  },
  {
    category: "unavailable",
    test: /video unavailable|this video is not available|not available in your country/i,
    message:
      "This video is unavailable — it may be region-blocked or taken down.",
    retryable: false,
  },
  {
    category: "disk-full",
    test: /no space left on device|ENOSPC/i,
    message: "The drive is full — free up space and try again.",
    retryable: false,
  },
  {
    category: "permission",
    test: /permission denied|EACCES|EPERM\b/i,
    message: "Permission denied writing to the media folder.",
    retryable: false,
  },
  {
    // Must precede "proxy" below: this is ffmpeg's own static compatibility
    // notice (printed whenever ffmpeg runs with a SOCKS proxy configured,
    // whether or not that's what actually failed), not a report that the
    // tunnel is down. The bare word "socks" in it would otherwise satisfy
    // the "proxy" pattern and mislabel a section-download/merge failure as
    // "the proxy could not be reached" — sending someone to check WireGuard
    // when the tunnel may be fine and the real failure is upstream of this
    // warning (e.g. a connection drop mid-segment-fetch during the merge).
    category: "ffmpeg-socks-merge",
    test: /ffmpeg does not support socks proxies/i,
    message:
      "A download step failed while merging through the SOCKS proxy (ffmpeg's own limitation, not necessarily a dead tunnel) — often a transient connection hiccup. Retrying.",
    retryable: true,
  },
  {
    category: "proxy",
    test:
      /unable to connect to proxy|connection refused|dial (tcp|proxy)|proxy (error|failed|connect)|socks5?h?:\/\/.*(refused|unreachable|failed)/i,
    message:
      "The download proxy (VPN SOCKS) could not be reached. Retrying — check WireGuard in Settings if this keeps happening.",
    retryable: true,
  },
  {
    category: "network",
    test: /getaddrinfo|ENOTFOUND|ECONNREFUSED|ECONNRESET|network is unreachable|EHOSTUNREACH/i,
    message:
      "Could not reach YouTube — check the server's network connection or VPN.",
    retryable: true,
  },
  {
    category: "timeout",
    test: /ETIMEDOUT|timed out|timeout/i,
    message: "The connection timed out. Retrying automatically.",
    retryable: true,
  },
  {
    category: "forbidden",
    test: /http error 403|403:\s*forbidden/i,
    message:
      "YouTube refused the video stream (HTTP 403). Retrying with a different player client. If it keeps happening, switch yt-dlp to nightly in Settings, or add a cookies.txt.",
    retryable: true,
  },
  {
    category: "audio-only",
    test: /no video stream|audio-only|no mergeable video file/i,
    message:
      "The download finished without a video stream. Retrying with a different player client and a video+audio merge.",
    retryable: true,
  },
  {
    category: "no-formats",
    test: /no video formats found/i,
    message:
      "YouTube did not return any playable formats. Retrying with a different player client.",
    retryable: true,
  },
  {
    category: "format",
    test: /requested format is not available/i,
    // Genuinely ambiguous: usually a real gap in available formats, sometimes a
    // CDN block that clears on retry. Retried, but worded honestly.
    message:
      "That quality isn't available for this video. Retrying in case it's a temporary block.",
    retryable: true,
  },
  {
    category: "postprocess",
    test: /postprocessing|ffmpeg (exited|error)|conversion failed/i,
    message: "The download finished but converting the file failed.",
    retryable: false,
  },
  {
    category: "vpn",
    test: /VPN is required|tunnel is down/i,
    message: "The VPN is required for downloads and is not connected.",
    retryable: true,
  },
  {
    category: "cancelled",
    test: /^cancelled$/i,
    message: "Cancelled.",
    retryable: false,
  },
];

/**
 * yt-dlp-wrap-plus and Node execFile hide the real failure behind
 * `Error code: Error: Command failed: /path/yt-dlp <entire argv>`.
 * The useful text is stderr, which those wrappers append *after* the command
 * line — long enough that a 200–300 char slice never reaches it.
 *
 * @param {string|Error|null|undefined} raw
 * @returns {string}
 */
function unwrapYtdlpError(raw) {
  const text =
    raw instanceof Error
      ? [raw.stderr, raw.message, String(raw)].filter(Boolean).join("\n")
      : String(raw || "");

  const stderrMark = text.search(/\nStderr:\s*\n/i);
  if (stderrMark >= 0) {
    const stderr = text.slice(stderrMark).replace(/^\nStderr:\s*\n/i, "").trim();
    if (stderr) return stderr;
  }

  // Node: "Command failed: /bin/yt-dlp ...args\n<stderr>". When raw is an
  // Error, `text` above joins raw.stderr + raw.message + String(raw) — if
  // the process truly wrote nothing to stderr, raw.message and String(raw)
  // both reduce to a bare "Command failed: <cmd>" restatement of each other,
  // so naively taking "whatever comes after the first line" returns that
  // restatement (e.g. "Error: Command failed: <cmd>") as if it were
  // diagnostic text. Reject a tail that's just another "Command failed:" /
  // "Error: Command failed:" wrapper — it carries no more information than
  // the command line itself.
  const cmdIdx = text.search(/Command failed:/i);
  if (cmdIdx >= 0) {
    const after = text.slice(cmdIdx);
    const nl = after.indexOf("\n");
    const tail = nl >= 0 ? after.slice(nl + 1).trim() : "";
    const tailIsRestatement =
      !tail || /^\s*Error code:/i.test(tail) || /^(error:\s*)?command failed:/i.test(tail);
    if (!tailIsRestatement) return tail;
    // Nothing beyond the invocation was ever captured — say that plainly
    // instead of silently handing back the command as if it explained the
    // failure (that's the gap this function used to have: a caller reading
    // the return value could not tell "no stderr exists" apart from "here
    // is the stderr", and would log/display the bare command as the reason).
    const cmdLine = (nl >= 0 ? after.slice(0, nl) : after).trim();
    return `yt-dlp produced no error output for this failure — ${cmdLine}`;
  }

  return text.replace(/^\s*Error code:\s*/i, "").trim();
}

/**
 * @param {string|Error|null|undefined} raw
 * @returns {{
 *   message: string,
 *   category: string,
 *   retryable: boolean,
 *   raw: string,
 * }}
 */
function parseYtDlpError(raw) {
  const trimmed = unwrapYtdlpError(raw);

  if (!trimmed) {
    return {
      message: "Failed for an unknown reason.",
      category: "unknown",
      retryable: false,
      raw: "",
    };
  }

  for (const p of ERROR_PATTERNS) {
    if (p.test.test(trimmed)) {
      return {
        message: p.message,
        category: p.category,
        retryable: p.retryable,
        raw: trimmed,
      };
    }
  }

  // Deliberately does NOT say "see technical details": this string is rendered
  // on surfaces that may not offer a details panel, and a message pointing at
  // UI that isn't there is worse than a vague one. Each surface decides whether
  // to show `raw`; the message stands on its own either way.
  return {
    message: "Download failed for an unknown reason.",
    category: "unknown",
    retryable: false,
    raw: trimmed,
  };
}

/** Convenience: just the human-readable line. */
function friendlyErrorMessage(raw) {
  return parseYtDlpError(raw).message;
}

module.exports = {
  parseYtDlpError,
  unwrapYtdlpError,
  friendlyErrorMessage,
  ERROR_PATTERNS,
};
