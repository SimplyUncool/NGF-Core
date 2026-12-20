"use strict";

const { SlashCommandBuilder } = require("discord.js");
const { readStoreRaw, writeStoreRaw } = require("./database.js");
const { createSuccessEmbed } = require("./embeds.js");

const MAX_REASON = 150;
const MAX_NOTICES = 5;
const NO_PINGS = { parse: [], repliedUser: false };

let state = null;

function load() {
    if (state) return state;
    try {
        const parsed = JSON.parse(readStoreRaw("afk") || "{}");
        state = parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
        console.error("Failed to load AFK state:", error);
        state = {};
    }
    state.guilds ??= {};
    return state;
}

function save() {
    writeStoreRaw("afk", JSON.stringify(load()));
}

function guildEntries(guildId) {
    const data = load();
    data.guilds[guildId] ??= {};
    return data.guilds[guildId];
}

function cleanReason(text) {
    return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_REASON) || "AFK";
}

const command = {
    data: new SlashCommandBuilder()
        .setName("afk")
        .setDescription("Mark yourself as AFK. People who ping or reply to you will be told.")
        .addStringOption(option => option
            .setName("reason")
            .setDescription("Why you are away")
            .setMaxLength(MAX_REASON)
            .setRequired(false)),

    async execute(interaction) {
        if (!interaction.guild) {
            return interaction.reply({ content: "This command can only be used in a server.", ephemeral: true });
        }
        const reason = cleanReason(interaction.options.getString("reason"));
        guildEntries(interaction.guild.id)[interaction.user.id] = { reason, since: Date.now() };
        save();
        return interaction.reply({
            embeds: [createSuccessEmbed(interaction.guild, "You are now AFK", reason)],
            allowedMentions: NO_PINGS
        });
    }
};

async function repliedAuthorId(message) {
    if (!message.reference?.messageId) return null;
    try {
        const referenced = await message.fetchReference();
        return referenced.author?.id ?? null;
    } catch {
        return null;
    }
}

function formatDuration(ms) {
    const minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? "" : "s"}`;
}

// Called for every guild message: clears the author's AFK and tells people who mentioned or replied to someone who is AFK.
async function handleMessage(message) {
    if (!message.guild || message.author.bot || message.system) return;
    const entries = guildEntries(message.guild.id);

    const own = entries[message.author.id];
    if (own) {
        delete entries[message.author.id];
        save();
        try {
            const notice = await message.reply({
                content: `Welcome back ${message.author}, I removed your AFK. You were away for ${formatDuration(Date.now() - own.since)}.`,
                allowedMentions: NO_PINGS
            });
            setTimeout(() => notice.delete().catch(() => {}), 10000);
        } catch (error) {
            console.error("AFK welcome error:", error);
        }
    }

    if (!Object.keys(entries).length) return;

    const targets = new Set(message.mentions.users.keys());
    const repliedId = await repliedAuthorId(message);
    if (repliedId) targets.add(repliedId);
    targets.delete(message.author.id);

    const lines = [];
    for (const userId of targets) {
        const entry = entries[userId];
        if (!entry) continue;
        lines.push(`<@${userId}> is AFK: ${entry.reason} (since <t:${Math.floor(entry.since / 1000)}:R>)`);
        if (lines.length >= MAX_NOTICES) break;
    }
    if (!lines.length) return;

    try {
        await message.reply({ content: lines.join("\n"), allowedMentions: NO_PINGS });
    } catch (error) {
        console.error("AFK notice error:", error);
    }
}

module.exports = { command, handleMessage };
