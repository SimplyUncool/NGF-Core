"use strict";

const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    PermissionsBitField,
    ChannelType,
    EmbedBuilder,
    AttachmentBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder
} = require("discord.js");
const { readStoreRaw, writeStoreRaw } = require("./database.js");
const { createErrorEmbed, createSuccessEmbed } = require("./embeds.js");
const { isConfigured, verifyPassword } = require("./securitycrypto.js");

const NO_PINGS = { parse: [], repliedUser: false };
const MAX_BLOCKED_JOINS = 1000;
const MAX_FAILED_ATTEMPTS = 5;
const ATTEMPT_LOCKOUT_MS = 15 * 60 * 1000;
const RAID_WINDOW_MS = 10 * 1000;
const RAID_ALERT_COOLDOWN_MS = 60 * 1000;

// What lockdown takes away from @everyone in every channel.
const CHANNEL_DENY = [
    "SendMessages", "SendMessagesInThreads", "CreatePublicThreads", "CreatePrivateThreads",
    "AddReactions", "SendVoiceMessages", "SendPolls", "Connect", "Speak"
].filter(name => typeof PermissionFlagsBits[name] === "bigint");

// ---------------------------------------------------------------- storage

let store = null;

function loadStore() {
    if (store) return store;
    try {
        const parsed = JSON.parse(readStoreRaw("security") || "{}");
        store = parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
        console.error("Failed to load security state:", error);
        store = {};
    }
    store.guilds ??= {};
    return store;
}

function saveStore() {
    writeStoreRaw("security", JSON.stringify(loadStore()));
}

function guildState(guildId) {
    const all = loadStore();
    all.guilds[guildId] ??= {};
    const state = all.guilds[guildId];
    state.logChannelId ??= null;
    state.minAccountAgeDays ??= 0;
    state.antiRaid ??= { enabled: false, threshold: 5 };
    state.botGuard ??= false;
    state.lockdown ??= null;
    state.lastLockdown ??= null;
    return state;
}

// ---------------------------------------------------------------- helpers

const busyGuilds = new Set();
const failedAttempts = new Map();
const recentJoins = new Map();
const lastRaidAlert = new Map();

function isOwner(interaction) {
    return Boolean(interaction.guild && interaction.guild.ownerId === interaction.user.id);
}

function ts(ms) {
    return `<t:${Math.floor(ms / 1000)}:F>`;
}

function iso(ms) {
    return new Date(ms).toISOString();
}

function duration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    const parts = [];
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days) parts.push(`${days}d`);
    if (hours) parts.push(`${hours}h`);
    if (minutes) parts.push(`${minutes}m`);
    parts.push(`${seconds % 60}s`);
    return parts.join(" ");
}

function clip(text, max = 1000) {
    const value = String(text);
    return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

function safeName(text) {
    return String(text).replace(/[`*_~|>@#]/g, "").slice(0, 60);
}

function remainingLockout(key) {
    const entry = failedAttempts.get(key);
    if (!entry?.lockedUntil) return 0;
    if (entry.lockedUntil <= Date.now()) {
        failedAttempts.delete(key);
        return 0;
    }
    return entry.lockedUntil - Date.now();
}

function recordFailure(key) {
    const entry = failedAttempts.get(key) ?? { count: 0, lockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= MAX_FAILED_ATTEMPTS) {
        entry.lockedUntil = Date.now() + ATTEMPT_LOCKOUT_MS;
        entry.count = 0;
    }
    failedAttempts.set(key, entry);
    return entry;
}

async function logChannelFor(guild) {
    const id = guildState(guild.id).logChannelId;
    if (!id) return null;
    const channel = guild.channels.cache.get(id) ?? await guild.channels.fetch(id).catch(() => null);
    return channel?.isTextBased() ? channel : null;
}

async function sendToLog(guild, payload) {
    const channel = await logChannelFor(guild);
    if (!channel) return false;
    try {
        await channel.send({ allowedMentions: NO_PINGS, ...payload });
        return true;
    } catch (error) {
        console.error("Security log send failed:", error);
        return false;
    }
}

function alertEmbed(title, description, color = 0xfee75c) {
    return new EmbedBuilder().setColor(color).setTitle(title).setDescription(clip(description, 4000)).setTimestamp();
}

// ---------------------------------------------------------------- lockdown

function botCanLockdown(guild) {
    const me = guild.members.me;
    if (!me) return "I could not find my own member in this server.";
    // Only permissions from my own roles count: lockdown strips @everyone and I must keep working.
    let own = 0n;
    for (const role of me.roles.cache.values()) {
        if (role.id !== guild.id) own |= role.permissions.bitfield;
    }
    const permissions = new PermissionsBitField(own);
    if (permissions.has(PermissionFlagsBits.Administrator)) return null;
    const needed = ["ManageRoles", "ManageChannels", "KickMembers", "ManageGuild", "ViewChannel", "SendMessages", "EmbedLinks", "AttachFiles"];
    const missing = needed.filter(name => !permissions.has(PermissionFlagsBits[name]));
    return missing.length ? `My own roles (not @everyone) must have: ${missing.join(", ")}. Otherwise I would lock myself out.` : null;
}

async function runLockdown(interaction) {
    const guild = interaction.guild;
    const state = guildState(guild.id);
    const startedAt = Date.now();
    const failures = [];

    const everyone = guild.roles.everyone;

    // 1. Snapshot everything we are about to change and save it first, so a restart cannot lose the way back.
    const roleSnapshot = [];
    const skippedRoles = [];
    for (const role of guild.roles.cache.values()) {
        if (role.permissions.bitfield === 0n) continue;
        if (role.id !== everyone.id && (role.managed || !role.editable)) {
            skippedRoles.push(role.name);
            continue;
        }
        roleSnapshot.push({ id: role.id, name: role.name, permissions: role.permissions.bitfield.toString() });
    }

    const channelSnapshot = [];
    for (const channel of guild.channels.cache.values()) {
        if (!channel.permissionOverwrites || channel.isThread?.()) continue;
        const overwrite = channel.permissionOverwrites.cache.get(everyone.id);
        const previous = {};
        for (const name of CHANNEL_DENY) {
            const bit = PermissionFlagsBits[name];
            previous[name] = overwrite?.allow.has(bit) ? true : overwrite?.deny.has(bit) ? false : null;
        }
        channelSnapshot.push({ id: channel.id, name: channel.name, previous });
    }

    state.lockdown = {
        active: true,
        startedAt,
        startedBy: { id: interaction.user.id, tag: interaction.user.tag },
        invitesWerePaused: guild.features.includes("INVITES_DISABLED"),
        roles: roleSnapshot,
        skippedRoles,
        channels: channelSnapshot,
        // Optimistic: everything is assumed changed until an edit fails, so a crash mid-way still restores fully.
        lockedChannels: channelSnapshot.map(entry => entry.id),
        changedRoles: roleSnapshot.map(entry => entry.id),
        keptBots: [],
        kickedBots: [],
        blockedJoins: [],
        failures: []
    };
    saveStore();
    const record = state.lockdown;

    // 2. Pause invites. New joins are also kicked as they arrive (see handleMemberAdd).
    try {
        if (typeof guild.disableInvites === "function") await guild.disableInvites(true);
    } catch (error) {
        failures.push(`Could not pause invites: ${error.message}`);
    }

    // 3. Kick every bot except this one.
    try {
        const members = await guild.members.fetch();
        for (const member of members.values()) {
            if (!member.user.bot || member.id === interaction.client.user.id) continue;
            if (!member.kickable) {
                record.keptBots.push({ id: member.id, tag: member.user.tag });
                failures.push(`Could not kick bot ${safeName(member.user.tag)} (${member.id})`);
                continue;
            }
            try {
                await member.kick(`Server lockdown started by ${interaction.user.tag}`);
                record.kickedBots.push({ id: member.id, tag: member.user.tag, at: Date.now() });
            } catch (error) {
                record.keptBots.push({ id: member.id, tag: member.user.tag });
                failures.push(`Could not kick bot ${safeName(member.user.tag)} (${member.id}): ${error.message}`);
            }
        }
    } catch (error) {
        failures.push(`Could not list members to find bots: ${error.message}`);
    }

    saveStore();

    // 4. Lock every channel for @everyone.
    const deny = Object.fromEntries(CHANNEL_DENY.map(name => [name, false]));
    for (const entry of channelSnapshot) {
        const channel = guild.channels.cache.get(entry.id);
        if (!channel) {
            record.lockedChannels = record.lockedChannels.filter(id => id !== entry.id);
            continue;
        }
        try {
            await channel.permissionOverwrites.edit(everyone, deny, { reason: "Server lockdown" });
        } catch (error) {
            record.lockedChannels = record.lockedChannels.filter(id => id !== entry.id);
            failures.push(`Could not lock #${safeName(entry.name)}: ${error.message}`);
        }
    }

    saveStore();

    // 5. Strip permissions from @everyone and every role I am allowed to edit.
    for (const entry of roleSnapshot) {
        const role = guild.roles.cache.get(entry.id);
        if (!role) {
            record.changedRoles = record.changedRoles.filter(id => id !== entry.id);
            continue;
        }
        try {
            await role.setPermissions(0n, "Server lockdown");
        } catch (error) {
            record.changedRoles = record.changedRoles.filter(id => id !== entry.id);
            failures.push(`Could not change role ${safeName(entry.name)}: ${error.message}`);
        }
    }

    record.failures = failures;
    state.lockdown = record;
    saveStore();
    return record;
}

async function runRestore(interaction) {
    const guild = interaction.guild;
    const state = guildState(guild.id);
    const record = state.lockdown;
    const failures = [];
    const everyone = guild.roles.everyone;
    const restoredAt = Date.now();

    const restoredChannels = [];
    for (const entry of record.channels) {
        if (!record.lockedChannels.includes(entry.id)) continue;
        const channel = guild.channels.cache.get(entry.id);
        if (!channel) continue;
        try {
            await channel.permissionOverwrites.edit(everyone, entry.previous, { reason: "Server lockdown restored" });
            const overwrite = channel.permissionOverwrites.cache.get(everyone.id);
            if (overwrite && overwrite.allow.bitfield === 0n && overwrite.deny.bitfield === 0n) {
                await overwrite.delete("Server lockdown restored").catch(() => {});
            }
            restoredChannels.push(entry.name);
        } catch (error) {
            failures.push(`Could not restore #${safeName(entry.name)}: ${error.message}`);
        }
    }

    const restoredRoles = [];
    for (const entry of record.roles) {
        if (!record.changedRoles.includes(entry.id)) continue;
        const role = guild.roles.cache.get(entry.id);
        if (!role) {
            failures.push(`Role ${safeName(entry.name)} no longer exists`);
            continue;
        }
        try {
            await role.setPermissions(BigInt(entry.permissions), "Server lockdown restored");
            restoredRoles.push(entry.name);
        } catch (error) {
            failures.push(`Could not restore role ${safeName(entry.name)}: ${error.message}`);
        }
    }

    if (!record.invitesWerePaused) {
        try {
            if (typeof guild.disableInvites === "function") await guild.disableInvites(false);
        } catch (error) {
            failures.push(`Could not re-enable invites: ${error.message}`);
        }
    }

    const finished = {
        ...record,
        active: false,
        restoredAt,
        restoredBy: { id: interaction.user.id, tag: interaction.user.tag },
        restoredChannelCount: restoredChannels.length,
        restoredRoleCount: restoredRoles.length,
        restoreFailures: failures
    };
    state.lastLockdown = finished;
    state.lockdown = null;
    saveStore();
    return finished;
}

function buildSummary(record, stage) {
    const restored = stage === "restored";
    const embed = new EmbedBuilder()
        .setColor(restored ? 0x57f287 : 0xed4245)
        .setTitle(restored ? "Lockdown Restored: Summary" : "Lockdown Activated")
        .setTimestamp()
        .addFields(
            { name: "Started", value: `${ts(record.startedAt)}\nby <@${record.startedBy.id}> (${safeName(record.startedBy.tag)})`, inline: false }
        );
    if (restored) {
        embed.addFields(
            { name: "Restored", value: `${ts(record.restoredAt)}\nby <@${record.restoredBy.id}> (${safeName(record.restoredBy.tag)})`, inline: false },
            { name: "Lockdown Lasted", value: duration(record.restoredAt - record.startedAt), inline: true },
            { name: "Restored Channels", value: String(record.restoredChannelCount), inline: true },
            { name: "Restored Roles", value: String(record.restoredRoleCount), inline: true }
        );
    } else {
        embed.addFields(
            { name: "Channels Locked", value: `${record.lockedChannels.length} of ${record.channels.length}`, inline: true },
            { name: "Roles Stripped", value: `${record.changedRoles.length} of ${record.roles.length}`, inline: true }
        );
    }
    embed.addFields(
        { name: "Bots Kicked", value: record.kickedBots.length ? clip(record.kickedBots.map(bot => `${safeName(bot.tag)} (${bot.id})`).join("\n"), 1000) : "None", inline: false },
        { name: "Joins Blocked", value: String(record.blockedJoins.length), inline: true }
    );
    const allFailures = [...(record.failures ?? []), ...(record.restoreFailures ?? [])];
    if (record.skippedRoles?.length) {
        embed.addFields({ name: "Roles I Could Not Edit", value: clip(record.skippedRoles.map(safeName).join(", "), 1000), inline: false });
    }
    if (allFailures.length) {
        embed.addFields({ name: `Problems (${allFailures.length})`, value: clip(allFailures.join("\n"), 1000), inline: false });
    }
    return embed;
}

function buildReport(record, stage) {
    const lines = [
        `Lockdown report (${stage})`,
        `Started:  ${iso(record.startedAt)} by ${record.startedBy.tag} (${record.startedBy.id})`
    ];
    if (stage === "restored") {
        lines.push(
            `Restored: ${iso(record.restoredAt)} by ${record.restoredBy.tag} (${record.restoredBy.id})`,
            `Duration: ${duration(record.restoredAt - record.startedAt)}`
        );
    }
    lines.push("", `Channels locked (${record.lockedChannels.length}):`);
    for (const entry of record.channels) if (record.lockedChannels.includes(entry.id)) lines.push(`  #${entry.name} (${entry.id})`);
    lines.push("", `Roles stripped (${record.changedRoles.length}):`);
    for (const entry of record.roles) if (record.changedRoles.includes(entry.id)) lines.push(`  ${entry.name} (${entry.id})`);
    if (record.skippedRoles?.length) lines.push("", `Roles I could not edit: ${record.skippedRoles.join(", ")}`);
    lines.push("", `Bots kicked (${record.kickedBots.length}):`);
    for (const bot of record.kickedBots) lines.push(`  ${iso(bot.at)}  ${bot.tag} (${bot.id})`);
    if (record.keptBots?.length) {
        lines.push("", `Bots I could not kick (${record.keptBots.length}):`);
        for (const bot of record.keptBots) lines.push(`  ${bot.tag} (${bot.id})`);
    }
    lines.push("", `Joins blocked (${record.blockedJoins.length}):`);
    for (const join of record.blockedJoins) lines.push(`  ${iso(join.at)}  ${join.tag} (${join.id})${join.bot ? " [bot]" : ""}`);
    const problems = [...(record.failures ?? []), ...(record.restoreFailures ?? [])];
    lines.push("", `Problems (${problems.length}):`);
    for (const problem of problems) lines.push(`  ${problem}`);
    return Buffer.from(lines.join("\n"), "utf8");
}

async function postSummary(guild, record, stage) {
    const file = new AttachmentBuilder(buildReport(record, stage), { name: `lockdown-${stage}-${record.startedAt}.txt` });
    return sendToLog(guild, { embeds: [buildSummary(record, stage)], files: [file] });
}

// ---------------------------------------------------------------- events

async function handleMemberAdd(member) {
    const guild = member.guild;
    const state = guildState(guild.id);

    if (state.lockdown?.active) {
        const join = { id: member.id, tag: member.user.tag, bot: member.user.bot, at: Date.now() };
        try {
            await member.kick("Server lockdown: joins are blocked");
        } catch (error) {
            console.error("Lockdown join kick failed:", error);
            join.failed = true;
        }
        if (state.lockdown.blockedJoins.length < MAX_BLOCKED_JOINS) state.lockdown.blockedJoins.push(join);
        saveStore();
        return;
    }

    if (member.user.bot && state.botGuard) {
        let kicked = false;
        try { await member.kick("Bot guard: new bots are not allowed"); kicked = true; } catch (error) { console.error("Bot guard kick failed:", error); }
        await sendToLog(guild, { embeds: [alertEmbed("Bot Guard", `${kicked ? "Kicked" : "Could not kick"} bot **${safeName(member.user.tag)}** (${member.id}) that joined ${ts(Date.now())}. Turn bot guard off with /security botguard to add bots.`, 0xed4245)] });
        return;
    }

    if (state.minAccountAgeDays > 0) {
        const minAge = state.minAccountAgeDays * 24 * 60 * 60 * 1000;
        const age = Date.now() - member.user.createdTimestamp;
        if (age < minAge) {
            await member.send(`You were removed from ${guild.name} because your Discord account is younger than ${state.minAccountAgeDays} day(s).`).catch(() => {});
            let kicked = false;
            try { await member.kick("Account is younger than the minimum account age"); kicked = true; } catch (error) { console.error("Account age kick failed:", error); }
            await sendToLog(guild, { embeds: [alertEmbed("Account Too New", `${kicked ? "Kicked" : "Could not kick"} **${safeName(member.user.tag)}** (${member.id}). Account created ${ts(member.user.createdTimestamp)}, minimum is ${state.minAccountAgeDays} day(s).`)] });
            return;
        }
    }

    if (state.antiRaid.enabled) {
        const now = Date.now();
        const joins = (recentJoins.get(guild.id) ?? []).filter(time => now - time < RAID_WINDOW_MS);
        joins.push(now);
        recentJoins.set(guild.id, joins);
        if (joins.length >= state.antiRaid.threshold && now - (lastRaidAlert.get(guild.id) ?? 0) > RAID_ALERT_COOLDOWN_MS) {
            lastRaidAlert.set(guild.id, now);
            await sendToLog(guild, { embeds: [alertEmbed("Possible Raid", `**${joins.length}** members joined in ${RAID_WINDOW_MS / 1000} seconds (alert threshold: ${state.antiRaid.threshold}). The server owner can run /security lockdown.`, 0xed4245)] });
        }
    }
}

// ---------------------------------------------------------------- command

function passwordModal(kind) {
    return new ModalBuilder()
        .setCustomId(`sec_pw:${kind}`)
        .setTitle(kind === "lockdown" ? "Activate Lockdown" : "Restore From Lockdown")
        .addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId("password")
                .setLabel("Security password")
                .setStyle(TextInputStyle.Short)
                .setMinLength(1)
                .setMaxLength(256)
                .setRequired(true)
        ));
}

const command = {
    data: new SlashCommandBuilder()
        .setName("security")
        .setDescription("Server security tools (server owner only).")
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(sub => sub.setName("lockdown").setDescription("Emergency: block joins, kick bots, strip permissions and lock all channels (needs the password)."))
        .addSubcommand(sub => sub.setName("restore").setDescription("End a lockdown and put permissions back (needs the password)."))
        .addSubcommand(sub => sub.setName("logchannel").setDescription("Set the channel that receives security summaries and alerts.")
            .addChannelOption(option => option.setName("channel").setDescription("Text channel for security logs").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true)))
        .addSubcommand(sub => sub.setName("accountage").setDescription("Kick new members whose account is younger than a number of days (0 turns it off).")
            .addIntegerOption(option => option.setName("days").setDescription("Minimum account age in days (0 = off)").setMinValue(0).setMaxValue(365).setRequired(true)))
        .addSubcommand(sub => sub.setName("antiraid").setDescription("Alert the security channel when many members join at once.")
            .addBooleanOption(option => option.setName("enabled").setDescription("Turn the alert on or off").setRequired(true))
            .addIntegerOption(option => option.setName("threshold").setDescription("Joins within 10 seconds that trigger the alert (default 5)").setMinValue(3).setMaxValue(50).setRequired(false)))
        .addSubcommand(sub => sub.setName("botguard").setDescription("Kick any bot that joins the server (turn off to add a bot).")
            .addBooleanOption(option => option.setName("enabled").setDescription("Turn bot guard on or off").setRequired(true)))
        .addSubcommand(sub => sub.setName("status").setDescription("Show the current security settings and lockdown state.")),

    async execute(interaction) {
        if (!interaction.guild) {
            return interaction.reply({ embeds: [createErrorEmbed("This command can only be used inside a server.")], ephemeral: true });
        }
        if (!isOwner(interaction)) {
            return interaction.reply({ embeds: [createErrorEmbed("Only the server owner can use security commands.", interaction.guild)], ephemeral: true });
        }

        const state = guildState(interaction.guild.id);
        const sub = interaction.options.getSubcommand();

        if (sub === "lockdown" || sub === "restore") {
            if (!isConfigured()) {
                return interaction.reply({ embeds: [createErrorEmbed("The security password is not configured on this bot, so lockdown and restore are disabled.", interaction.guild)], ephemeral: true });
            }
            if (sub === "lockdown") {
                if (state.lockdown?.active) return interaction.reply({ embeds: [createErrorEmbed("A lockdown is already active. Use /security restore to end it.", interaction.guild)], ephemeral: true });
                if (!(await logChannelFor(interaction.guild))) return interaction.reply({ embeds: [createErrorEmbed("Set a security log channel first with /security logchannel. The lockdown summary is sent there.", interaction.guild)], ephemeral: true });
                const problem = botCanLockdown(interaction.guild);
                if (problem) return interaction.reply({ embeds: [createErrorEmbed(problem, interaction.guild)], ephemeral: true });
            } else if (!state.lockdown?.active) {
                return interaction.reply({ embeds: [createErrorEmbed("There is no active lockdown to restore.", interaction.guild)], ephemeral: true });
            }
            return interaction.showModal(passwordModal(sub));
        }

        if (sub === "logchannel") {
            const selected = interaction.options.getChannel("channel", true);
            const channel = interaction.guild.channels.cache.get(selected.id);
            const me = interaction.guild.members.me;
            const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles];
            if (!channel || !me || !needed.every(bit => channel.permissionsFor(me)?.has(bit))) {
                return interaction.reply({ embeds: [createErrorEmbed("I need View Channel, Send Messages, Embed Links and Attach Files in that channel.", interaction.guild)], ephemeral: true });
            }
            state.logChannelId = channel.id;
            saveStore();
            return interaction.reply({ embeds: [createSuccessEmbed(interaction.guild, "Security Log Channel Set", `Security summaries and alerts will be sent to ${channel}.`)], ephemeral: true });
        }

        if (sub === "accountage") {
            state.minAccountAgeDays = interaction.options.getInteger("days", true);
            saveStore();
            return interaction.reply({ embeds: [createSuccessEmbed(interaction.guild, "Minimum Account Age", state.minAccountAgeDays ? `New members with accounts younger than **${state.minAccountAgeDays}** day(s) will be kicked.` : "Minimum account age check is off.")], ephemeral: true });
        }

        if (sub === "antiraid") {
            state.antiRaid.enabled = interaction.options.getBoolean("enabled", true);
            const threshold = interaction.options.getInteger("threshold");
            if (threshold) state.antiRaid.threshold = threshold;
            saveStore();
            return interaction.reply({ embeds: [createSuccessEmbed(interaction.guild, "Raid Alerts", state.antiRaid.enabled ? `I will alert the security channel when **${state.antiRaid.threshold}** or more members join within ${RAID_WINDOW_MS / 1000} seconds.` : "Raid alerts are off.")], ephemeral: true });
        }

        if (sub === "botguard") {
            state.botGuard = interaction.options.getBoolean("enabled", true);
            saveStore();
            return interaction.reply({ embeds: [createSuccessEmbed(interaction.guild, "Bot Guard", state.botGuard ? "Any bot that joins will be kicked and reported." : "Bots may join again.")], ephemeral: true });
        }

        // status
        const lock = state.lockdown;
        const logChannel = state.logChannelId ? `<#${state.logChannelId}>` : "Not set";
        const embed = new EmbedBuilder()
            .setColor(lock?.active ? 0xed4245 : 0x5865f2)
            .setTitle("Security Status")
            .addFields(
                { name: "Lockdown", value: lock?.active ? `**Active** since ${ts(lock.startedAt)}\nBots kicked: ${lock.kickedBots.length} - Joins blocked: ${lock.blockedJoins.length}` : "Not active", inline: false },
                { name: "Security Log Channel", value: logChannel, inline: true },
                { name: "Password", value: isConfigured() ? "Configured" : "**Not configured**", inline: true },
                { name: "Minimum Account Age", value: state.minAccountAgeDays ? `${state.minAccountAgeDays} day(s)` : "Off", inline: true },
                { name: "Raid Alerts", value: state.antiRaid.enabled ? `On (${state.antiRaid.threshold} joins / ${RAID_WINDOW_MS / 1000}s)` : "Off", inline: true },
                { name: "Bot Guard", value: state.botGuard ? "On" : "Off", inline: true }
            );
        if (state.lastLockdown) {
            embed.addFields({ name: "Last Lockdown", value: `${ts(state.lastLockdown.startedAt)} - lasted ${duration(state.lastLockdown.restoredAt - state.lastLockdown.startedAt)}`, inline: false });
        }
        return interaction.reply({ embeds: [embed], ephemeral: true });
    }
};

async function handleModal(interaction) {
    if (!interaction.guild || !interaction.customId?.startsWith("sec_pw:")) return;
    const kind = interaction.customId.split(":")[1];
    if (kind !== "lockdown" && kind !== "restore") return;

    const guild = interaction.guild;
    // Acknowledge at once: everything below can take longer than Discord's 3 second window.
    await interaction.deferReply({ ephemeral: true });
    const fail = message => interaction.editReply({ embeds: [createErrorEmbed(message, guild)] });

    if (!isOwner(interaction)) return fail("Only the server owner can use security commands.");

    const state = guildState(guild.id);
    const attemptKey = `${guild.id}:${interaction.user.id}`;

    const locked = remainingLockout(attemptKey);
    if (locked) return fail(`Too many wrong passwords. Try again in ${duration(locked)}.`);

    const password = interaction.fields.getTextInputValue("password");
    if (!verifyPassword(password)) {
        const entry = recordFailure(attemptKey);
        await sendToLog(guild, { embeds: [alertEmbed("Wrong Security Password", `<@${interaction.user.id}> entered a wrong password for **${kind}** ${ts(Date.now())}.${entry.lockedUntil ? ` Locked out until ${ts(entry.lockedUntil)}.` : ""}`, 0xed4245)] });
        return fail("Wrong password.");
    }
    failedAttempts.delete(attemptKey);

    if (busyGuilds.has(guild.id)) return fail("A lockdown action is already running for this server.");
    if (kind === "lockdown" && state.lockdown?.active) return fail("A lockdown is already active.");
    if (kind === "restore" && !state.lockdown?.active) return fail("There is no active lockdown to restore.");
    if (kind === "lockdown") {
        if (!(await logChannelFor(guild))) return fail("Set a security log channel first with /security logchannel.");
        const problem = botCanLockdown(guild);
        if (problem) return fail(problem);
    }

    busyGuilds.add(guild.id);
    try {
        if (kind === "lockdown") {
            const record = await runLockdown(interaction);
            const posted = await postSummary(guild, record, "active");
            return interaction.editReply({ embeds: [createSuccessEmbed(guild, "Lockdown Active", `Locked ${record.lockedChannels.length} channels, stripped ${record.changedRoles.length} roles, kicked ${record.kickedBots.length} bots. Joins are blocked. ${posted ? "Summary sent to the security channel." : "I could not post the summary to the security channel."} Use /security restore to end it.`)] });
        }
        const finished = await runRestore(interaction);
        const posted = await postSummary(guild, finished, "restored");
        return interaction.editReply({ embeds: [createSuccessEmbed(guild, "Lockdown Restored", `Restored ${finished.restoredChannelCount} channels and ${finished.restoredRoleCount} roles. Kicked bots stay removed. ${posted ? "The combined summary was sent to the security channel." : "I could not post the summary to the security channel."}`)] });
    } catch (error) {
        console.error("Security action failed:", error);
        return fail("Something went wrong. Check /security status and the bot logs.").catch(() => {});
    } finally {
        busyGuilds.delete(guild.id);
    }
}

module.exports = { command, handleModal, handleMemberAdd };
