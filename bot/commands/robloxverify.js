"use strict";

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
    SlashCommandBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    PermissionFlagsBits
} = require("discord.js");
const { loadData, saveData } = require("./database.js");

const AUTHORIZE_URL = "https://apis.roblox.com/oauth/v1/authorize";
const TOKEN_URL = "https://apis.roblox.com/oauth/v1/token";
const USERINFO_URL = "https://apis.roblox.com/oauth/v1/userinfo";
const STATE_TTL_MS = 10 * 60 * 1000;
const VERIFICATION_COOLDOWN_MS = 30 * 1000;
const MAX_PENDING = 1000;
const PENDING_FILE = path.resolve(__dirname, "..", ".roblox-oauth-pending.json");
const IP_LOG_FILE = path.resolve(__dirname, "..", "data", "roblox-verification-ip.log");
const pending = new Map();
const activeByDiscord = new Map();
const cooldowns = new Map();

function required(name) {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is required for Roblox verification.`);
    return value;
}

function config() {
    return {
        clientId: required("ROBLOX_CLIENT_ID"),
        clientSecret: required("ROBLOX_CLIENT_SECRET"),
        redirectUri: required("ROBLOX_REDIRECT_URI"),
        guildId: required("ROBLOX_GUILD_ID"),
        verifiedRoleId: required("ROBLOX_VERIFIED_ROLE_ID")
    };
}

function base64url(buffer) {
    return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64urlDecode(value) {
    const normalized = String(value).replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(normalized + "=".repeat((4 - normalized.length % 4) % 4), "base64");
}

function randomString(bytes = 32) {
    return base64url(crypto.randomBytes(bytes));
}

function pkceChallenge(verifier) {
    return base64url(crypto.createHash("sha256").update(verifier).digest());
}

function timingSafeEqualStrings(a, b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function pendingKey() {
    return crypto.createHash("sha256").update(required("ROBLOX_CLIENT_SECRET"), "utf8").digest();
}

function encryptPending(transaction) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", pendingKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(transaction), "utf8"), cipher.final()]);
    return { iv: base64url(iv), tag: base64url(cipher.getAuthTag()), data: base64url(ciphertext) };
}

function decryptPending(record) {
    try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", pendingKey(), base64urlDecode(record.iv));
        decipher.setAuthTag(base64urlDecode(record.tag));
        return JSON.parse(Buffer.concat([decipher.update(base64urlDecode(record.data)), decipher.final()]).toString("utf8"));
    } catch {
        return null;
    }
}

function readPersistentPending() {
    try {
        if (!fs.existsSync(PENDING_FILE)) return {};
        const parsed = JSON.parse(fs.readFileSync(PENDING_FILE, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        console.error("Failed to read Roblox OAuth pending sessions:", error.message);
        return {};
    }
}

function writePersistentPending(records) {
    const dir = path.dirname(PENDING_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${PENDING_FILE}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temp, JSON.stringify(records), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, PENDING_FILE);
}

function persistPending() {
    const records = {};
    for (const [state, transaction] of pending) records[state] = encryptPending(transaction);
    writePersistentPending(records);
}

function restorePending() {
    const records = readPersistentPending();
    const now = Date.now();
    for (const [state, record] of Object.entries(records)) {
        const transaction = decryptPending(record);
        if (!transaction || !transaction.discordId || !transaction.guildId || !transaction.codeVerifier || !Number.isFinite(transaction.createdAt) || now - transaction.createdAt > STATE_TTL_MS) continue;
        pending.set(state, transaction);
        activeByDiscord.set(transaction.discordId, state);
    }
    persistPending();
}

function cleanupPending() {
    const now = Date.now();
    const cutoff = now - STATE_TTL_MS;
    let changed = false;
    for (const [state, transaction] of pending) {
        if (transaction.createdAt < cutoff) {
            pending.delete(state);
            if (activeByDiscord.get(transaction.discordId) === state) activeByDiscord.delete(transaction.discordId);
            changed = true;
        }
    }
    if (changed) persistPending();
    for (const [discordId, timestamp] of cooldowns) {
        if (timestamp + VERIFICATION_COOLDOWN_MS < now) cooldowns.delete(discordId);
    }
}

function authorizationUrl(discordId) {
    cleanupPending();
    const cfg = config();
    const lastStart = cooldowns.get(discordId);
    if (lastStart && Date.now() - lastStart < VERIFICATION_COOLDOWN_MS) throw new Error("Please wait a few seconds before starting verification again.");
    if (pending.size >= MAX_PENDING) throw new Error("Verification is temporarily busy. Please try again shortly.");

    const previousState = activeByDiscord.get(discordId);
    if (previousState) pending.delete(previousState);

    const state = randomString(32);
    const codeVerifier = randomString(64);
    const transaction = { discordId, guildId: cfg.guildId, codeVerifier, createdAt: Date.now() };
    pending.set(state, transaction);
    activeByDiscord.set(discordId, state);
    cooldowns.set(discordId, Date.now());
    persistPending();

    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("client_id", cfg.clientId);
    url.searchParams.set("redirect_uri", cfg.redirectUri);
    url.searchParams.set("scope", "openid profile");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
}

async function exchangeCode(code, codeVerifier) {
    const cfg = config();
    const body = new URLSearchParams({ code, code_verifier: codeVerifier, grant_type: "authorization_code", client_id: cfg.clientId, client_secret: cfg.clientSecret });
    const response = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    if (!response.ok) {
        const text = await response.text();
        console.error(`Roblox token exchange failed (${response.status}):`, text.slice(0, 500));
        throw new Error("Roblox authorization could not be completed.");
    }
    return response.json();
}

async function getUserInfo(accessToken) {
    const response = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) {
        const text = await response.text();
        console.error(`Roblox userinfo failed (${response.status}):`, text.slice(0, 500));
        throw new Error("Roblox account information could not be retrieved.");
    }
    return response.json();
}

function ensureLinks(data, guildId) {
    data.settings ??= {};
    data.settings.robloxLinks ??= {};
    data.settings.robloxLinks[guildId] ??= {};
    return data.settings.robloxLinks[guildId];
}

function escapeHtml(value) {
    return String(value).replace(/[&<>\"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[character]));
}

function clientIp(request) {
    const remote = String(request.socket?.remoteAddress || "");
    const trustedProxy = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (trustedProxy) {
        const forwarded = request.headers["x-forwarded-for"];
        if (typeof forwarded === "string" && forwarded.trim()) return forwarded.split(",")[0].trim();
        const realIp = request.headers["x-real-ip"];
        if (typeof realIp === "string" && realIp.trim()) return realIp.trim();
    }
    return remote || "unknown";
}

function logVerificationIp(request) {
    try {
        const dir = path.dirname(IP_LOG_FILE);
        fs.mkdirSync(dir, { recursive: true });
        const fd = fs.openSync(IP_LOG_FILE, "a", 0o600);
        try {
            fs.writeSync(fd, `${JSON.stringify({ timestamp: new Date().toISOString(), ip: clientIp(request), event: "roblox_oauth_callback" })}\n`);
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        console.error("Failed to write Roblox verification IP log:", error.message);
    }
}

function page(title, body) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>NextGen Football Verification</title><style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#111827;color:#f9fafb}.card{max-width:520px;padding:32px;border-radius:18px;background:#1f2937;text-align:center;box-shadow:0 12px 40px #0006}h1{margin-top:0}p{color:#d1d5db}</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1>${body}</div></body></html>`;
}

function successPage(username, discordTag) {
    return page("Verification successful", `<p><strong>${escapeHtml(username)}</strong> is now linked to <strong>${escapeHtml(discordTag)}</strong>.</p><p>You can close this page and return to Discord.</p>`);
}

function errorPage(message) {
    return page("Verification failed", `<p>${escapeHtml(message)}</p><p>Return to Discord and try again.</p>`);
}

function sendHtml(response, status, html) {
    response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Pragma": "no-cache", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'", "X-Frame-Options": "DENY" });
    response.end(html);
}

async function handleCallback(client, request, requestUrl, response) {
    logVerificationIp(request);
    const params = new URL(requestUrl, "http://localhost").searchParams;
    const state = params.get("state");
    const code = params.get("code");
    const oauthError = params.get("error");

    if (oauthError) {
        if (state) {
            const transaction = pending.get(state);
            pending.delete(state);
            if (transaction && activeByDiscord.get(transaction.discordId) === state) activeByDiscord.delete(transaction.discordId);
            persistPending();
        }
        throw new Error("Roblox authorization was cancelled or denied. Start verification again if needed.");
    }
    if (!state || !code || params.get("error_description")) throw new Error("The Roblox authorization response was incomplete.");

    let transaction = pending.get(state);
    if (!transaction) {
        const record = readPersistentPending()[state];
        if (record) transaction = decryptPending(record);
        if (transaction) pending.set(state, transaction);
    }
    if (!transaction || Date.now() - transaction.createdAt > STATE_TTL_MS) {
        if (transaction) pending.delete(state);
        persistPending();
        throw new Error("This verification session expired. Start verification again.");
    }
    pending.delete(state);
    if (activeByDiscord.get(transaction.discordId) === state) activeByDiscord.delete(transaction.discordId);
    persistPending();

    const cfg = config();
    if (!timingSafeEqualStrings(transaction.guildId, cfg.guildId)) throw new Error("Invalid verification server.");

    const tokens = await exchangeCode(code, transaction.codeVerifier);
    if (!tokens.access_token) throw new Error("Roblox did not return an access token.");

    const user = await getUserInfo(tokens.access_token);
    const robloxId = String(user.sub || "");
    const username = String(user.preferred_username || user.name || "Unknown");
    if (!/^\d+$/.test(robloxId)) throw new Error("Roblox returned an invalid user ID.");

    const guild = await client.guilds.fetch(cfg.guildId);
    const member = await guild.members.fetch(transaction.discordId);
    const role = await guild.roles.fetch(cfg.verifiedRoleId);
    if (!role) throw new Error("The configured Verified role does not exist.");
    if (!role.editable) throw new Error("The bot cannot assign the Verified role. Check the bot role hierarchy and Manage Roles permission.");

    const data = loadData();
    const links = ensureLinks(data, cfg.guildId);
    const existingDiscord = links[robloxId];
    if (existingDiscord && existingDiscord.discordId !== member.id) throw new Error("That Roblox account is already linked to another Discord account in this server.");

    const oldLinks = JSON.parse(JSON.stringify(links));
    for (const linkedRobloxId of Object.keys(links)) {
        if (links[linkedRobloxId]?.discordId === member.id && linkedRobloxId !== robloxId) delete links[linkedRobloxId];
    }
    links[robloxId] = { discordId: member.id, username, displayName: String(user.name || username), profile: typeof user.profile === "string" ? user.profile : null, verifiedAt: new Date().toISOString() };

    const addedRole = !member.roles.cache.has(role.id);
    if (addedRole) await member.roles.add(role, "Roblox OAuth verification");

    try {
        saveData(data);
    } catch (error) {
        if (addedRole) await member.roles.remove(role, "Rolling back failed Roblox verification database save").catch(rollbackError => console.error("Failed to roll back Verified role:", rollbackError));
        Object.keys(links).forEach(key => delete links[key]);
        Object.assign(links, oldLinks);
        throw error;
    }

    sendHtml(response, 200, successPage(username, member.user.tag || member.user.username));
}

function startWebServer(client) {
    const port = Number(process.env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port.");

    restorePending();

    const server = http.createServer(async (request, response) => {
        try {
            const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
            if (request.method !== "GET") {
                response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", "Allow": "GET", "Cache-Control": "no-store" });
                response.end("Method not allowed");
                return;
            }
            if (url.pathname === "/roblox/callback") {
                await handleCallback(client, request, url.toString(), response);
                return;
            }
            if (url.pathname === "/health") {
                response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
                response.end("ok");
                return;
            }
            response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
            response.end("Not found");
        } catch (error) {
            console.error("Roblox verification HTTP error:", error);
            if (!response.headersSent) sendHtml(response, 400, errorPage(error.message || "Verification failed. Please return to Discord and try again."));
        }
    });

    server.listen(port, "0.0.0.0", () => console.log(`Roblox verification web server listening on port ${port}`));
    setInterval(cleanupPending, 60_000).unref();
    return server;
}

function verificationEmbed() {
    return new EmbedBuilder().setTitle("Roblox Verification").setDescription("Link your Roblox account to your Discord account using Roblox's official OAuth authorization flow.\n\nYou will be redirected to Roblox to sign in and approve the connection. **Never enter your Roblox password, cookie, or 2FA code into Discord or our bot.**").setColor(0x5865f2).setFooter({ text: "NextGen Football • Roblox Verification" });
}

function oauthLinkButton(discordId) {
    return new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Continue to Roblox").setStyle(ButtonStyle.Link).setURL(authorizationUrl(discordId)));
}

function permanentVerifyButton() {
    return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("roblox_verify").setLabel("Verify with Roblox").setStyle(ButtonStyle.Primary));
}

async function sendOrEditPanel(interaction) {
    const data = loadData();
    const panel = data.settings?.robloxVerificationPanel;
    if (panel?.channelId && panel?.messageId) {
        try {
            const channel = await interaction.client.channels.fetch(panel.channelId);
            const message = await channel.messages.fetch(panel.messageId);
            await message.edit({ embeds: [verificationEmbed()], components: [permanentVerifyButton()] });
            return interaction.reply({ content: `Verification panel updated in <#${panel.channelId}>.`, ephemeral: true });
        } catch (error) {
            console.warn("Existing Roblox verification panel could not be edited; creating a new one:", error.message);
        }
    }
    const message = await interaction.channel.send({ embeds: [verificationEmbed()], components: [permanentVerifyButton()] });
    data.settings.robloxVerificationPanel = { channelId: message.channel.id, messageId: message.id };
    saveData(data);
    return interaction.reply({ content: "Verification panel posted. The button is permanent and generates a fresh OAuth session for each click.", ephemeral: true });
}

const command = {
    data: new SlashCommandBuilder().setName("verify").setDescription("Start Roblox account verification or manage the verification panel.").addSubcommand(subcommand => subcommand.setName("panel").setDescription("Post or update the permanent Roblox verification panel.")),
    async execute(interaction) {
        if (!interaction.guild) return interaction.reply({ content: "This command can only be used in a server.", ephemeral: true });
        const cfg = config();
        if (interaction.guild.id !== cfg.guildId) return interaction.reply({ content: "Roblox verification is not enabled for this server.", ephemeral: true });
        const subcommand = interaction.options.getSubcommand(false);
        if (subcommand === "panel") {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return interaction.reply({ content: "You need Manage Server to manage the verification panel.", ephemeral: true });
            if (!interaction.channel?.isTextBased?.() || !interaction.channel.send) return interaction.reply({ content: "Run this command in a text channel where the bot can send messages.", ephemeral: true });
            return sendOrEditPanel(interaction);
        }
        return interaction.reply({ embeds: [verificationEmbed()], components: [oauthLinkButton(interaction.user.id)], ephemeral: true });
    },
    async handleButton(interaction) {
        if (!interaction.guild || interaction.guild.id !== config().guildId) return interaction.reply({ content: "Roblox verification is not enabled here.", ephemeral: true });
        return interaction.reply({ embeds: [verificationEmbed()], components: [oauthLinkButton(interaction.user.id)], ephemeral: true });
    },
    startWebServer
};

module.exports = { command, handleButton: command.handleButton, startWebServer };
