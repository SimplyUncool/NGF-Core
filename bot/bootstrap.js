"use strict";

require("dotenv").config();

const storage = require("./neonFsBridge.js");

storage.initialize()
    .then(() => require("./main.js"))
    .catch(error => {
        console.error("Neon storage initialization failed:", error);
        process.exitCode = 1;
    });

process.on("SIGTERM", async () => {
    try { await storage.flush(); } catch (error) { console.error("Neon shutdown flush failed:", error); }
    process.exit(0);
});
