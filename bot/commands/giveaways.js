"use strict";

const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { loadData, saveData } = require("./database.js");
const { createErrorEmbed, createSuccessEmbed } = require("./embeds.js");
const timers = new Map();

function canManage(i) {
    return i.guild.ownerId === i.user.id || i.memberPermissions?.has(PermissionFlagsBits.Administrator) || i.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
}
function storeFor(data) {
    data.settings.giveaways ??= {};
    return data.settings.giveaways;
}
function guildStore(store, guildId) {
    store[guildId] ??= {};
    return store[guildId];
}
function embedFor(g, ended) {
    const e = new EmbedBuilder().setColor(ended ? 0x747f8d : 0x5865f2).setTitle(ended ? "Giveaway Ended" : "Giveaway")
        .setDescription("**Prize:** " + g.prize + "\n**Winners:** " + g.winnerCount + "\n**Entries:** " + g.entries.length + "\n**Hosted by:** <@" + g.hostId + ">\n" + (ended ? "**Ended:** <t:" + Math.floor(g.endedAt / 1000) + ":R>" : "**Ends:** <t:" + Math.floor(g.endAt / 1000) + ":R>"))
        .setFooter({ text: "Giveaway ID: " + g.id }).setTimestamp();
    if (ended) e.addFields({ name: "Winner(s)", value: g.winnerIds.length ? g.winnerIds.map(id => "<@" + id + ">").join(", ") : "No eligible entries." });
    return e;
}
function rowFor(id, disabled) {
    return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("giveaway_join:" + id).setLabel("Enter Giveaway").setStyle(ButtonStyle.Success).setDisabled(Boolean(disabled)));
}
function chooseWinners(entries, count, excluded) {
    const pool = [...new Set(entries)].filter(id => !excluded.includes(id)), winners = [];
    while (pool.length && winners.length < count) winners.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    return winners;
}
async function finish(guildId, id, client, excluded = []) {
    const data = loadData(), all = guildStore(storeFor(data), guildId), g = all[id], guild = client.guilds.cache.get(guildId);
    if (!g || !guild) return null;
    const channel = await guild.channels.fetch(g.channelId).catch(() => null);
    if (!channel?.isTextBased()) return null;
    g.ended = true;
    g.endedAt = Date.now();
    g.winnerIds = chooseWinners(g.entries, g.winnerCount, excluded);
    saveData(data);
    const message = await channel.messages.fetch(g.messageId).catch(() => null);
    if (message) await message.edit({ embeds: [embedFor(g, true)], components: [rowFor(g.id, true)] }).catch(console.error);
    const text = g.winnerIds.length ? "Congratulations " + g.winnerIds.map(id => "<@" + id + ">").join(", ") + "! You won **" + g.prize + "**. Giveaway ID: " + id : "The giveaway for **" + g.prize + "** ended with no valid entries. Giveaway ID: " + id;
    await channel.send({ content: text, allowedMentions: { users: g.winnerIds } }).catch(console.error);
    return g;
}
function schedule(guildId, id, client) {
    const key = guildId + ":" + id;
    if (timers.has(key)) clearTimeout(timers.get(key));
    const data = loadData(), g = guildStore(storeFor(data), guildId)[id];
    if (!g || g.ended) return;
    const timer = setTimeout(() => finish(guildId, id, client).catch(console.error), Math.max(0, g.endAt - Date.now()));
    timer.unref?.();
    timers.set(key, timer);
}
function scheduleActive(client) {
    const data = loadData(), all = storeFor(data);
    for (const [guildId, entries] of Object.entries(all)) for (const [id, g] of Object.entries(entries || {})) if (!g.ended) schedule(guildId, id, client);
}
const command = {
    data: new SlashCommandBuilder().setName("giveaway").setDescription("Create and manage server giveaways.")
        .addSubcommand(s => s.setName("create").setDescription("Start a giveaway.")
            .addStringOption(o => o.setName("prize").setDescription("What is being given away").setMaxLength(200).setRequired(true))
            .addChannelOption(o => o.setName("channel").setDescription("Where to post the giveaway").setRequired(true))
            .addIntegerOption(o => o.setName("duration").setDescription("Duration in minutes (5–10080)").setMinValue(5).setMaxValue(10080).setRequired(true))
            .addIntegerOption(o => o.setName("winners").setDescription("Number of winners (1–10)").setMinValue(1).setMaxValue(10).setRequired(false)))
        .addSubcommand(s => s.setName("end").setDescription("End a giveaway now.").addStringOption(o => o.setName("id").setDescription("Giveaway ID").setRequired(true)))
        .addSubcommand(s => s.setName("reroll").setDescription("Choose a replacement winner.").addStringOption(o => o.setName("id").setDescription("Giveaway ID").setRequired(true)))
        .addSubcommand(s => s.setName("list").setDescription("List this server's giveaways.")),
    async execute(i) {
        if (!i.guild) return i.reply({ content: "Giveaways can only be managed inside a server.", ephemeral: true });
        if (!canManage(i)) return i.reply({ embeds: [createErrorEmbed("Only the server owner or server administrators can manage giveaways.", i.guild)], ephemeral: true });
        const data = loadData(), all = guildStore(storeFor(data), i.guild.id), sub = i.options.getSubcommand();
        if (sub === "create") {
            const prize = i.options.getString("prize", true).trim(), channel = i.options.getChannel("channel", true), duration = i.options.getInteger("duration", true), winnerCount = i.options.getInteger("winners") || 1;
            if (!channel?.isTextBased()) return i.reply({ embeds: [createErrorEmbed("Choose a text channel.", i.guild)], ephemeral: true });
            const permissions = channel.permissionsFor(i.guild.members.me);
            if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) return i.reply({ embeds: [createErrorEmbed("I need View Channel, Send Messages, and Embed Links in " + channel + ".", i.guild)], ephemeral: true });
            const id = require("crypto").randomBytes(4).toString("hex"), now = Date.now();
            const g = { id, guildId: i.guild.id, channelId: channel.id, messageId: null, prize, winnerCount, hostId: i.user.id, entries: [], winnerIds: [], ended: false, createdAt: now, endAt: now + duration * 60000, endedAt: null };
            const message = await channel.send({ embeds: [embedFor(g, false)], components: [rowFor(id, false)] });
            g.messageId = message.id;
            all[id] = g;
            saveData(data);
            schedule(i.guild.id, id, i.client);
            return i.reply({ embeds: [createSuccessEmbed(i.guild, "Giveaway Started", "Giveaway " + id + " for **" + prize + "** is live in " + channel + " and ends <t:" + Math.floor(g.endAt / 1000) + ":R>.")], ephemeral: true });
        }
        if (sub === "list") {
            const rows = Object.values(all).sort((a, b) => b.createdAt - a.createdAt).slice(0, 25);
            const description = rows.map(g => g.id + " — " + g.prize + " — " + (g.ended ? "Ended" : "Active, " + g.entries.length + " entries")).join("\n") || "No giveaways have been created.";
            return i.reply({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle("Giveaways").setDescription(description.slice(0, 4096))], ephemeral: true });
        }
        const id = i.options.getString("id", true).trim(), g = all[id];
        if (!g) return i.reply({ embeds: [createErrorEmbed("Giveaway ID not found in this server. Use /giveaway list to view IDs.", i.guild)], ephemeral: true });
        if (sub === "end") {
            if (g.ended) return i.reply({ embeds: [createErrorEmbed("That giveaway has already ended. Use reroll to choose another winner.", i.guild)], ephemeral: true });
            const result = await finish(i.guild.id, id, i.client);
            if (!result) return i.reply({ embeds: [createErrorEmbed("I couldn't access the giveaway channel or message.", i.guild)], ephemeral: true });
            const key = i.guild.id + ":" + id;
            if (timers.has(key)) clearTimeout(timers.get(key));
            timers.delete(key);
            return i.reply({ embeds: [createSuccessEmbed(i.guild, "Giveaway Ended", "Giveaway " + id + " ended.")], ephemeral: true });
        }
        if (sub === "reroll") {
            if (!g.ended) return i.reply({ embeds: [createErrorEmbed("End the giveaway before rerolling.", i.guild)], ephemeral: true });
            const result = await finish(i.guild.id, id, i.client, g.winnerIds || []);
            if (!result) return i.reply({ embeds: [createErrorEmbed("I couldn't access the giveaway channel or message.", i.guild)], ephemeral: true });
            return i.reply({ embeds: [createSuccessEmbed(i.guild, "Giveaway Rerolled", result.winnerIds.length ? "New winner(s): " + result.winnerIds.map(id => "<@" + id + ">").join(", ") : "No eligible entries remain.")], ephemeral: true });
        }
    }
};
async function handleInteraction(i) {
    if (!i.isButton() || !i.customId?.startsWith("giveaway_join:")) return false;
    const id = i.customId.split(":")[1], data = loadData(), all = guildStore(storeFor(data), i.guild.id), g = all[id];
    if (!g || g.ended || Date.now() >= g.endAt) return i.reply({ content: "This giveaway has ended.", ephemeral: true });
    if (i.user.bot) return i.reply({ content: "Bots cannot enter giveaways.", ephemeral: true });
    if (g.entries.includes(i.user.id)) return i.reply({ content: "You have already entered this giveaway.", ephemeral: true });
    g.entries.push(i.user.id);
    saveData(data);
    const message = await i.channel.messages.fetch(g.messageId).catch(() => null);
    if (message) await message.edit({ embeds: [embedFor(g, false)], components: [rowFor(g.id, false)] }).catch(() => {});
    return i.reply({ content: "You're entered in the giveaway for **" + g.prize + "**.", ephemeral: true });
}
module.exports = { command, handleInteraction, scheduleActive };
