"use strict";

// Servers (guild IDs) permitted to use this bot. Interactions from any other
// server, or from DMs, are rejected in main.js before a command runs.
const ALLOWED_GUILD_IDS = [
    "1581212761273143429"
];

function isGuildAllowed(guildId) {
    return typeof guildId === "string" && ALLOWED_GUILD_IDS.includes(guildId);
}

module.exports = { ALLOWED_GUILD_IDS, isGuildAllowed };
