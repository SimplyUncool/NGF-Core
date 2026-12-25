"use strict";

const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require("discord.js");
const { readStoreRaw, writeStoreRaw } = require("./database.js");

// Everything @everyone could use to post: messages, replies in threads, new threads, reactions, voice messages and polls.
const LOCK_PERMISSIONS = [
    "SendMessages",
    "SendMessagesInThreads",
    "CreatePublicThreads",
    "CreatePrivateThreads",
    "AddReactions",
    "SendVoiceMessages",
    "SendPolls"
].filter(name => typeof PermissionFlagsBits[name] === "bigint");

function loadLocks() {
    try {
        const parsed = JSON.parse(readStoreRaw("locks") || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

function saveLocks(locks) {
    writeStoreRaw("locks", JSON.stringify(locks));
}

function previousState(channel, everyoneId) {
    const overwrite = channel.permissionOverwrites.cache.get(everyoneId);
    const previous = {};
    for (const name of LOCK_PERMISSIONS) {
        const bit = PermissionFlagsBits[name];
        previous[name] = overwrite?.allow.has(bit) ? true : overwrite?.deny.has(bit) ? false : null;
    }
    return previous;
}

function checkContext(interaction) {
    if (!interaction.guild || !interaction.channel) return "This command can only be used in a server channel.";
    if (!interaction.channel.isThread?.() && !interaction.channel.permissionOverwrites) return "This channel type cannot be locked.";
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) && !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return "You need the Manage Channels permission.";
    const me = interaction.guild.members.me;
    const botIsAdmin = me?.permissions?.has(PermissionFlagsBits.Administrator) === true;
    if (!me || (!botIsAdmin && !interaction.channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageChannels))) return "I need the Manage Channels permission in this channel.";
    return null;
}

const lockCommand = {
    data: new SlashCommandBuilder()
        .setName("lock")
        .setDescription("Lock a channel or thread: no @everyone messages, no new threads.")
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

    async execute(interaction) {
        const problem = checkContext(interaction);
        if (problem) return interaction.reply({ content: problem, ephemeral: true });

        const channel = interaction.channel;
        const everyone = interaction.guild.roles.everyone;
        const locks = loadLocks();
        if (channel.isThread?.()) {
            if (channel.locked) return interaction.reply({ content: "This thread is already locked.", ephemeral: true });
            try {
                await channel.setLocked(true, `Thread locked by ${interaction.user.tag}`);
                return interaction.reply({ embeds: [new EmbedBuilder().setColor(0xed4245).setTitle("Thread Locked").setDescription("Only moderators can send messages in this thread now.")] });
            } catch (error) {
                console.error("Lock error:", error);
                return interaction.reply({ content: "I could not lock this thread. Check that I have Manage Threads.", ephemeral: true });
            }
        }
        if (locks[channel.id]) {
            return interaction.reply({ content: "This channel is already locked. Use /unlock to open it again.", ephemeral: true });
        }

        const previous = previousState(channel, everyone.id);
        try {
            await channel.permissionOverwrites.edit(
                everyone,
                Object.fromEntries(LOCK_PERMISSIONS.map(name => [name, false])),
                { reason: `Channel locked by ${interaction.user.tag}` }
            );

            // Make sure the bot itself can still talk here if it only relied on @everyone.
            const me = interaction.guild.members.me;
            if (!channel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages)) {
                await channel.permissionOverwrites.edit(me, { SendMessages: true, SendMessagesInThreads: true }).catch(() => {});
            }

            locks[channel.id] = { previous, by: interaction.user.id, at: Date.now() };
            saveLocks(locks);

            return interaction.reply({
                embeds: [new EmbedBuilder()
                    .setColor(0xed4245)
                    .setTitle("Channel Locked")
                    .setDescription("@everyone can no longer send messages, react, or create public or private threads in this channel.")],
                allowedMentions: { parse: [] }
            });
        } catch (error) {
            console.error("Lock error:", error);
            return interaction.reply({ content: `Lock failed: ${error.message || error.code || "Unknown Discord API error"}. Verify channel type and Manage Channels; Administrator should bypass channel permission restrictions.`, ephemeral: true });
        }
    }
};

const unlockCommand = {
    data: new SlashCommandBuilder()
        .setName("unlock")
        .setDescription("Undo /lock in this channel and restore the previous permissions.")
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

    async execute(interaction) {
        const problem = checkContext(interaction);
        if (problem) return interaction.reply({ content: problem, ephemeral: true });

        const channel = interaction.channel;
        const everyone = interaction.guild.roles.everyone;
        const locks = loadLocks();
        if (channel.isThread?.()) {
            if (!channel.locked) return interaction.reply({ content: "This thread is not locked.", ephemeral: true });
            try {
                await channel.setLocked(false, `Thread unlocked by ${interaction.user.tag}`);
                return interaction.reply({ embeds: [new EmbedBuilder().setColor(0x57f287).setTitle("Thread Unlocked").setDescription("This thread is open again.")] });
            } catch (error) {
                console.error("Unlock error:", error);
                return interaction.reply({ content: "I could not unlock this thread. Check that I have Manage Threads.", ephemeral: true });
            }
        }
        const record = locks[channel.id];
        if (!record) return interaction.reply({ content: "This channel was not locked with /lock.", ephemeral: true });

        try {
            await channel.permissionOverwrites.edit(everyone, record.previous, { reason: `Channel unlocked by ${interaction.user.tag}` });
            const overwrite = channel.permissionOverwrites.cache.get(everyone.id);
            if (overwrite && overwrite.allow.bitfield === 0n && overwrite.deny.bitfield === 0n) {
                await overwrite.delete().catch(() => {});
            }
            delete locks[channel.id];
            saveLocks(locks);
            return interaction.reply({
                embeds: [new EmbedBuilder().setColor(0x57f287).setTitle("Channel Unlocked").setDescription("The previous permissions for @everyone were restored.")],
                allowedMentions: { parse: [] }
            });
        } catch (error) {
            console.error("Unlock error:", error);
            return interaction.reply({ content: `Unlock failed: ${error.message || error.code || "Unknown Discord API error"}. Verify Manage Channels and channel access.`, ephemeral: true });
        }
    }
};

module.exports = { lockCommand, unlockCommand, LOCK_PERMISSIONS };
