const assert = require("assert");
const { parseYtDlpError, unwrapYtdlpError } = require("../src/lib/error-parse");

const forbidden = parseYtDlpError(
  "ERROR: unable to download video data: HTTP Error 403: Forbidden"
);
assert.strictEqual(forbidden.category, "forbidden");
assert.strictEqual(forbidden.retryable, true);
assert.ok(/403/.test(forbidden.message));
assert.ok(forbidden.raw.includes("403"));

const audioOnly = parseYtDlpError(
  "Download finished but the file has no video stream (audio-only; file=video.mp4 v=none a=aac)."
);
assert.strictEqual(audioOnly.category, "audio-only");
assert.strictEqual(audioOnly.retryable, true);

const noFormats = parseYtDlpError(
  "ERROR: [youtube] abc: No video formats found!"
);
assert.strictEqual(noFormats.category, "no-formats");
assert.strictEqual(noFormats.retryable, true);

const bot = parseYtDlpError("Sign in to confirm you’re not a bot");
assert.strictEqual(bot.category, "bot-check");
assert.strictEqual(bot.retryable, true);

const wrapped = unwrapYtdlpError(
  "\nError code: Error: Command failed: /app/bin/yt-dlp --proxy socks5h://127.0.0.1:25344 --extractor-args youtube:player_client=default,-android_vr --referer https://www.youtube.com/\n\nStderr:\nERROR: [youtube] abc: Requested format is not available"
);
assert.ok(wrapped.includes("Requested format is not available"), wrapped);
assert.ok(!wrapped.includes("Command failed"), wrapped);

const parsedWrap = parseYtDlpError(
  "\nError code: Error: Command failed: /app/bin/yt-dlp --proxy socks5h://127.0.0.1:25344\n\nStderr:\nERROR: unable to download video data: HTTP Error 403: Forbidden"
);
assert.strictEqual(parsedWrap.category, "forbidden");

const proxyErr = parseYtDlpError("ERROR: Unable to connect to proxy");
assert.strictEqual(proxyErr.category, "proxy");
assert.strictEqual(proxyErr.retryable, true);

// ffmpeg prints this generic compatibility notice whenever it runs with a
// SOCKS proxy configured, regardless of whether that's what actually
// failed — the bare word "socks" in it must not get misclassified as "the
// tunnel is down" (real production text from a --download-sections/clip
// job that failed while the tunnel was otherwise up and serving regular
// downloads fine).
const ffmpegSocksMerge = parseYtDlpError(
  "Error: [format] 270+140 v=avc1.640028 a=mp4a.40.2 1920x1080 m3u8_native+https\n" +
    "WARNING: ffmpeg does not support SOCKS proxies. Downloading is likely to fail. Consider adding --hls-prefer-native to your command.\n\n\n" +
    "ERROR: ffmpeg exited with code 1"
);
assert.strictEqual(ffmpegSocksMerge.category, "ffmpeg-socks-merge");
assert.strictEqual(ffmpegSocksMerge.retryable, true);
assert.ok(
  !/could not be reached/i.test(ffmpegSocksMerge.message),
  "must not claim the proxy itself is unreachable"
);

// A genuine proxy-unreachable error mentioning a socks5h:// URL must still
// classify as "proxy", not fall through to "unknown".
const realProxyDown = parseYtDlpError(
  "ProxyError: Unable to connect to proxy socks5h://127.0.0.1:25344: connection refused"
);
assert.strictEqual(realProxyDown.category, "proxy");
assert.strictEqual(realProxyDown.retryable, true);

const unknown = parseYtDlpError("some totally new extractor crash");
assert.strictEqual(unknown.category, "unknown");
assert.ok(unknown.raw.includes("extractor crash"));

console.log("error-parse.test.js ok");

// Expired / rotated cookie jar gets its own actionable category.
const staleCookies = parseYtDlpError(
  "ERROR: [youtube] abc: The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure."
);
assert.strictEqual(staleCookies.category, "cookies");
