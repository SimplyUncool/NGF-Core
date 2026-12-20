"use strict";

const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");

const MAX_PURGE = 1000;
const TWO_WEEKS = 14 * 24 * 60 * 60 * 1000;

const command = {
    data: new SlashCommandBuilder()
        .setName("purge")
        .setDescription("Delete recent messages in this channel (blank deletes the maximum).")
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addIntegerOption(option => option
            .setName("amount")
            .setDescription(`How many messages to delete (1-${MAX_PURGE}). Leave blank for the maximum.`)
            .setMinValue(1)
            .setMaxValue(MAX_PURGE)
            .setRequired(false)),

    async execute(interaction) {
        if (!interaction.guild || !interaction.channel?.bulkDelete) {
            return interaction.reply({ content: "This command can only be used in a server text channel.", ephemeral: true });
        }
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
            return interaction.reply({ content: "You need the Manage Messages permission.", ephemeral: true });
        }
        const channel = interaction.channel;
        const me = interaction.guild.members.me;
        const mine = me && channel.permissionsFor(me);
        if (!mine?.has(PermissionFlagsBits.ManageMessages) || !mine.has(PermissionFlagsBits.ReadMessageHistory)) {
            return interaction.reply({ content: "I need Manage Messages and Read Message History in this channel.", ephemeral: true });
        }

        const requested = interaction.options.getInteger("amount") ?? MAX_PURGE;
        await interaction.deferReply({ ephemeral: true });

        let remaining = requested;
        let deleted = 0;
        let before;
        let hitOldMessages = false;

        try {
            // Discord only bulk-deletes messages younger than 14 days, 100 at a time. Pinned messages are kept.
            for (let round = 0; round < 15 && remaining > 0; round++) {
                const batch = await channel.messages.fetch({ limit: 100, before });
                if (!batch.size) break;
                before = batch.last().id;

                const cutoff = Date.now() - TWO_WEEKS + 60000;
                const eligible = batch.filter(message => !message.pinned && message.createdTimestamp > cutoff);
                if (eligible.size < batch.filter(message => !message.pinned).size) hitOldMessages = true;

                const ids = [...eligible.keys()].slice(0, remaining);
                if (ids.length) {
                    const result = await channel.bulkDelete(ids, true);
                    deleted += result.size;
                    remaining -= ids.length;
                }
                if (hitOldMessages || batch.size < 100) break;
            }
        } catch (error) {
            console.error("Purge error:", error);
            return interaction.editReply({ content: `I deleted ${deleted} message(s) and then hit an error. Check my permissions in this channel.` });
        }

        const notes = [];
        if (hitOldMessages) notes.push("messages older than 14 days cannot be bulk deleted");
        if (deleted < requested && !hitOldMessages) notes.push("there were no more messages to delete");
        return interaction.editReply({ content: `Deleted ${deleted} message(s)${notes.length ? ` (${notes.join("; ")})` : ""}. Pinned messages were kept.` });
    }
};

module.exports = { command };
