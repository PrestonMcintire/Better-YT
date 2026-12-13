#!/usr/bin/env node
/** Stands in for ffmpeg in tests: writes a small file to the output path. FAKE_FFMPEG_MODE=fail fails. */
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_FFMPEG_MODE === "fail") {
  process.stderr.write("Invalid data found when processing input\n");
  process.exit(1);
}
const out = args[args.length - 1];
const at = args.indexOf("-ss");
fs.writeFileSync(out, out.endsWith(".jpg") ? "fake jpg" : `fake clip from ${args[args.indexOf("-i") + 1]} at ${args[at + 1]} for ${args[args.indexOf("-t") + 1]}`);
