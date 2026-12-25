"use strict";
const { SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle } = require("discord.js");
const tickets = require("./tickets.js");
function reportPanel(guild) {
 return { embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle("Report a Violation or Contact Staff").setDescription("Report server misconduct, league rule violations, cheating, abuse, threats, scams, or other concerns. Reports are delivered privately to staff.\n\nFor general help or a private conversation, open a support ticket.").setFooter({ text: guild.name + " • Staff Support" })], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("report_submit").setLabel("Report Violation").setStyle(ButtonStyle.Danger), new ButtonBuilder().setCustomId("report_ticket").setLabel("Contact Staff (Ticket)").setStyle(ButtonStyle.Primary))] };
}
function reportModal() {
 return new ModalBuilder().setCustomId("report_modal").setTitle("Submit a Staff Report").addComponents(
  new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("scope").setLabel("Report type").setPlaceholder("Server violation or League violation").setStyle(TextInputStyle.Short).setMaxLength(60).setRequired(true)),
  new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("reported").setLabel("Person(s) involved (name or ID)").setStyle(TextInputStyle.Short).setMaxLength(200).setRequired(false)),
  new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("details").setLabel("What happened? Include dates/context").setStyle(TextInputStyle.Paragraph).setMaxLength(1500).setRequired(true)),
  new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("evidence").setLabel("Evidence link(s), if any").setStyle(TextInputStyle.Short).setMaxLength(500).setRequired(false)));
}
const command = {
 data: new SlashCommandBuilder().setName("report").setDescription("Publish the member report and staff ticket panel.").addSubcommand(sub => sub.setName("panel").setDescription("Send the panel to a public channel.").addChannelOption(o => o.setName("channel").setDescription("Public channel for the panel").addChannelTypes(ChannelType.GuildText).setRequired(true))),
 async execute(i) {
  if (!i.guild) return i.reply({ content: "This command can only be used in a server.", ephemeral: true });
  if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) && i.guild.ownerId !== i.user.id) return i.reply({ content: "You need Manage Server permission to publish the report panel.", ephemeral: true });
  const ch=i.options.getChannel("channel",true), message=await ch.send(reportPanel(i.guild));
  return i.reply({ content: `Report panel published in ${ch} (${message.id}).`, ephemeral: true });
 }
};
async function handleInteraction(i) {
 if (i.customId==="report_submit" && i.isButton()) return i.showModal(reportModal());
 if (i.customId==="report_ticket" && i.isButton()) return tickets.handleButton(i);
 if (i.customId==="report_modal" && i.isModalSubmit()) {
  const { guild: cfg }=tickets.getGuildConfig(i.guild.id), ch=cfg.reportsChannelId ? i.guild.channels.cache.get(cfg.reportsChannelId) : null;
  if (!ch?.isTextBased()) return i.reply({ content:"The staff report channel is not configured. Please contact a server administrator or open a ticket.",ephemeral:true });
  const scope=i.fields.getTextInputValue("scope").trim(), reported=i.fields.getTextInputValue("reported").trim()||"Not specified", details=i.fields.getTextInputValue("details").trim(), evidence=i.fields.getTextInputValue("evidence").trim()||"Not provided";
  const embed=new EmbedBuilder().setColor(0xed4245).setTitle("New Member Report").setDescription(details.slice(0,4000)).addFields({name:"Report Type",value:scope.slice(0,200),inline:true},{name:"Reported Person(s)",value:reported.slice(0,1000),inline:true},{name:"Submitted By",value:`${i.user} (${i.user.id})`,inline:false},{name:"Evidence",value:evidence.slice(0,1000),inline:false},{name:"Origin",value:`<#${i.channelId}> • ${i.guild.name}`,inline:false}).setTimestamp();
  await ch.send({embeds:[embed],allowedMentions:{parse:[]}});
  return i.reply({content:"Your report was delivered to staff. For a private back-and-forth conversation, use Contact Staff (Ticket) on the panel.",ephemeral:true});
 }
 return false;
}
module.exports={command,handleInteraction,reportPanel};
