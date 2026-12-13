#!/usr/bin/env node
/** Starts Better-YT. Configuration comes from the environment (see config.js). */
const http = require("node:http");
const { load } = require("./config");
const db = require("./db");
const { createApp } = require("./app");

const config = load();
const database = db.open(config.dbFile);
const app = createApp({ config, db: database });
const server = http.createServer(app);

server.listen(config.port, config.host, () => {
  console.log(`Better-YT ${config.version} is running on http://${config.host}:${config.port}`);
});

function stop() {
  server.close(async () => {
    await app.close();
    database.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
