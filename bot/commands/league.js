"use strict";

const {
  SlashCommandBuilder, MessageFlags, ContainerBuilder, TextDisplayBuilder,
  SeparatorBuilder, SeparatorSpacingSize, SectionBuilder, ThumbnailBuilder, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, StringSelectMenuBuilder, RoleSelectMenuBuilder, UserSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle
} = require("discord.js");
const { loadData, saveData, getRosterLimit } = require("./database.js");
const { ensureGuildMembers, getRosterPlayers, isRosterFull } = require("./rosterutils.js");
const { hasAccess } = require("./permissions.js");
const { assignManagerRoles, removeFormerManagerRoles } = require("./managerrole.js");
const { removeAssistantManagerRoleIfUnused } = require("./assistantmanagerrole.js");
const { removePlayerManagerRoleIfUnused } = require("./playermanagerrole.js");
const { findTeamAccess } = require("./teamstaff.js");

const V2 = MessageFlags.IsComponentsV2;
const EPHEMERAL = MessageFlags.Ephemeral;
const command = {
  data: new SlashCommandBuilder().setName("league").setDescription("Open the unified NextGen Football league hub."),
  async execute(i) {
    if (!i.guild) return i.reply({ content: "Use this command inside the league server.", flags: EPHEMERAL });
    const data = loadData();
    if (!hasAccess(data, i.user.id, "league_admin", i)) return i.reply({ content: "You need to be added to League Administration in /config to open this panel.", flags: EPHEMERAL });
    await i.reply({ components: [hub(i.guild, data)], flags: V2 });
  }
};

function state(data, guildId) {
  data.settings.offers ??= {};
  const key = "__league__" + guildId;
  data.settings.offers[key] ??= { matches: [], disputes: [], nextMatchId: 1, nextDisputeId: 1 };
  const s = data.settings.offers[key];
  s.matches ??= []; s.disputes ??= []; s.nextMatchId ??= 1; s.nextDisputeId ??= 1;
  return s;
}
function t(content) { return new TextDisplayBuilder().setContent(content); }
function r(...items) { return new ActionRowBuilder().addComponents(...items); }
function b(label, id, style = ButtonStyle.Secondary) { return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style); }
function titleCase(value) {
  return String(value).toLowerCase().replace(/\\b[a-z]/g, letter => letter.toUpperCase());
}
function panel(title, body, rows = [], color = 0x5865f2) {
  const c = new ContainerBuilder().setAccentColor(color)
    .addTextDisplayComponents(t("# " + titleCase(title)))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(t(body));
  for (const row of rows) c.addActionRowComponents(row);
  return c;
}
function hub(guild, data) {
  const s = state(data, guild.id);
  const teams = Object.keys(data.teams).filter(id => guild.roles.cache.has(id)).length;
  const pending = s.matches.filter(m => m.status === "pending").length;
  const disputes = s.disputes.filter(d => d.status === "open").length;
  return panel("NEXTGEN FOOTBALL • LEAGUE HUB",
    "League operations in one place.\n\n**Registered teams:** " + teams +
    "\n**Results awaiting staff approval:** " + pending + "\n**Open disputes:** " + disputes,
    [r(b("Teams", "league:teams", ButtonStyle.Primary), b("Fixtures", "league:matches"), b("Standings", "league:standings")),
     r(b("Disputes", "league:disputes"), b("Staff review", "league:review", ButtonStyle.Success))]);
}
function teamsView(guild, data) {
  const entries = Object.entries(data.teams).filter(([id]) => guild.roles.cache.has(id));
  const list = entries.map(([id, team]) => {
    const role = guild.roles.cache.get(id);
    return role ? "**" + role.name + "** — Manager: " + (team.managerid ? "<@" + team.managerid + ">" : "Vacant") : null;
  }).filter(Boolean);
  const rows = [];
  if (entries.length) rows.push(r(new StringSelectMenuBuilder().setCustomId("league:team-select").setPlaceholder("Select a team to manage").addOptions(entries.slice(0, 25).map(([id]) => ({ label: guild.roles.cache.get(id).name.slice(0, 100), value: id })))));
  rows.push(r(b("Register team", "league:register", ButtonStyle.Success), b("Back", "league:home")));
  return panel("TEAMS", list.length ? list.join("\n") : "No registered teams.", rows);
}
function matchesView(guild, data) {
  const matches = state(data, guild.id).matches.slice(-25).reverse();
  const options = matches.map(m => ({ label: ("#" + m.id + " " + (guild.roles.cache.get(m.home)?.name || "Unknown") + " vs " + (guild.roles.cache.get(m.away)?.name || "Unknown")).slice(0, 100), value: String(m.id), description: (m.status + (m.date ? " • " + m.date : "")).slice(0, 100) }));
  const rows = [];
  if (options.length) rows.push(r(new StringSelectMenuBuilder().setCustomId("league:match").setPlaceholder("Select a fixture").addOptions(options)));
  rows.push(r(b("Create fixture", "league:create", ButtonStyle.Success), b("Back", "league:home")));
  return panel("FIXTURES & RESULTS", options.length ? "Select a match to view its status and available actions." : "No fixtures have been created.", rows);
}
function standingsView(guild, data) {
  const table = Object.entries(data.teams).map(([id]) => ({ id, role: guild.roles.cache.get(id), p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 })).filter(x => x.role);
  const byId = new Map(table.map(x => [x.id, x]));
  for (const m of state(data, guild.id).matches.filter(x => x.status === "approved" && x.score)) {
    const h = byId.get(m.home), a = byId.get(m.away); if (!h || !a) continue;
    const hs = m.score.home, as = m.score.away;
    h.p++; a.p++; h.gf += hs; h.ga += as; a.gf += as; a.ga += hs;
    if (hs > as) { h.w++; a.l++; h.pts += 3; } else if (as > hs) { a.w++; h.l++; a.pts += 3; } else { h.d++; a.d++; h.pts++; a.pts++; }
  }
  table.sort((a, b) => b.pts - a.pts || (b.gf - b.ga) - (a.gf - a.ga) || b.gf - a.gf || a.role.name.localeCompare(b.role.name));
  const lines = table.map((x, i) => (i + 1) + ". **" + x.role.name + "** — " + x.pts + " pts | " + x.p + " P | " + x.w + " W | " + x.d + " D | " + x.l + " L | " + (x.gf - x.ga) + " GD");
  return panel("OFFICIAL STANDINGS", lines.length ? lines.join("\n") : "No registered teams.", [r(b("Refresh", "league:standings"), b("Back", "league:home"))]);
}
function matchView(guild, data, id, viewer, isStaff = false) {
  const m = state(data, guild.id).matches.find(x => x.id === id);
  if (!m) return panel("MATCH NOT FOUND", "This fixture no longer exists.", [r(b("Back", "league:matches"))], 0xed4245);
  const rows = [];
  if (m.status === "scheduled" && isStaff) rows.push(r(b("Submit result", "league:result:" + id, ButtonStyle.Success), b("Open dispute", "league:dispute:" + id, ButtonStyle.Danger)));
  if (m.status === "pending" && isStaff) rows.push(r(b("Approve result", "league:approve:" + id, ButtonStyle.Success), b("Reject result", "league:reject:" + id, ButtonStyle.Danger)));
  rows.push(r(b("Back to matches", "league:matches"), b("Home", "league:home")));
  const body = "**" + (guild.roles.cache.get(m.home)?.name || "Deleted team") + " vs " + (guild.roles.cache.get(m.away)?.name || "Deleted team") +
    "**\n**Date:** " + (m.date || "Not scheduled") + "\n**Status:** " + m.status +
    (m.score ? "\n**Submitted score:** " + m.score.home + "–" + m.score.away + "\n**Submitted by:** <@" + m.submittedBy + ">" : "") +
    (m.decision ? "\n**Staff decision:** " + m.decision : "");
  return panel("MATCH #" + id, body, rows, m.status === "approved" ? 0x57f287 : 0x5865f2);
}
function disputesView(guild, data) {
  const list = state(data, guild.id).disputes.filter(d => d.status === "open").slice(-25).reverse();
  const opts = list.map(d => ({ label: "Dispute #" + d.id + " • Match #" + d.matchId, value: String(d.id), description: d.reason.slice(0, 90) }));
  const rows = [];
  if (opts.length) rows.push(r(new StringSelectMenuBuilder().setCustomId("league:dispute-select").setPlaceholder("Select a dispute").addOptions(opts)));
  rows.push(r(b("Back", "league:home")));
  return panel("MATCH DISPUTES", opts.length ? "Select a dispute to inspect it." : "No open disputes.", rows);
}
function reviewView(guild, data) {
  const s = state(data, guild.id);
  const pending = s.matches.filter(m => m.status === "pending").slice(-25).reverse();
  const disputes = s.disputes.filter(d => d.status === "open").slice(-25).reverse();
  const rows = [];
  if (pending.length) rows.push(r(new StringSelectMenuBuilder().setCustomId("league:review-match").setPlaceholder("Review submitted results").addOptions(pending.map(m => ({ label: "Match #" + m.id, value: String(m.id), description: (guild.roles.cache.get(m.home)?.name || "?") + " vs " + (guild.roles.cache.get(m.away)?.name || "?") })))));
  if (disputes.length) rows.push(r(new StringSelectMenuBuilder().setCustomId("league:review-dispute").setPlaceholder("Review disputes").addOptions(disputes.map(d => ({ label: "Dispute #" + d.id + " • Match #" + d.matchId, value: String(d.id) })))));
  rows.push(r(b("Back", "league:home")));
  return panel("STAFF REVIEW", "**Results awaiting approval:** " + pending.length + "\n**Open disputes:** " + disputes.length, rows);
}
function disputeView(guild, data, id) {
  const d = state(data, guild.id).disputes.find(x => x.id === id);
  if (!d) return panel("DISPUTE NOT FOUND", "This dispute no longer exists.", [r(b("Back", "league:disputes"))], 0xed4245);
  return panel("DISPUTE #" + id, "**Match:** #" + d.matchId + "\n**Manager:** <@" + d.manager + ">\n**Reason:** " + d.reason + "\n**Evidence:** " + (d.evidence || "Not supplied") + "\n**Status:** " + d.status,
    [r(b("Uphold", "league:uphold:" + id, ButtonStyle.Success), b("Reject", "league:close:" + id, ButtonStyle.Danger)), r(b("Back", "league:review"))], 0xed8a35);
}
function modal(id, title, fields) {
  return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(...fields.map(f => new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(f.id).setLabel(f.label).setStyle(f.long ? TextInputStyle.Paragraph : TextInputStyle.Short).setMaxLength(f.max || 500).setRequired(!!f.required))));
}
function managerFor(data, userId, match) {
  return data.teams[match.home]?.managerid === userId || data.teams[match.away]?.managerid === userId;
}
async function handleInteraction(i) {
  if (!i.guild) return true;
  const data = loadData(), s = state(data, i.guild.id), id = i.customId;
  const staff = hasAccess(data, i.user.id, "league_admin", i);
  const update = component => i.update({ components: [component] });
  if (!staff) return i.reply({ content: "This league panel is public, but only members on the League Administration access list can use it.", flags: EPHEMERAL });
  if (id === "league:home") return update(hub(i.guild, data));
  if (id === "league:teams") return update(teamsView(i.guild, data));
  if (id === "league:register") return i.reply({ components: [panel("REGISTER TEAM", "Select the Discord role already created for this team.", [r(new RoleSelectMenuBuilder().setCustomId("league:register-role").setPlaceholder("Select team role").setMinValues(1).setMaxValues(1)), r(b("Cancel", "league:teams"))])], flags: V2 | EPHEMERAL });
  if (id === "league:register-role") {
    const roleId = i.values[0], role = i.guild.roles.cache.get(roleId);
    if (!role || role.id === i.guild.id || data.teams[roleId]) return i.reply({ content: "Choose a valid, unregistered team role.", flags: EPHEMERAL });
    if ([data.settings.managerRoles[i.guild.id], data.settings.assistantManagerRoles[i.guild.id], data.settings.playerManagerRoles[i.guild.id]].includes(roleId)) return i.reply({ content: "That role is configured as a staff role, not a team role.", flags: EPHEMERAL });
    return i.update({ components: [panel("APPOINT MANAGER", "Choose the team's first manager.", [r(new UserSelectMenuBuilder().setCustomId("league:register-manager:" + roleId).setPlaceholder("Select manager").setMinValues(1).setMaxValues(1)), r(b("Cancel", "league:teams"))])] });
  }
  if (id.startsWith("league:register-manager:")) {
    const roleId = id.split(":")[2], role = i.guild.roles.cache.get(roleId), userId = i.values[0];
    const member = await i.guild.members.fetch(userId).catch(() => null);
    if (!role || data.teams[roleId] || !member || member.user.bot || findTeamAccess(data, userId) || Object.keys(data.teams).some(teamId => member.roles.cache.has(teamId))) return i.reply({ content: "That team or manager selection is no longer valid.", flags: EPHEMERAL });
    try { await assignManagerRoles(member, role, data, "Team registered by " + i.user.tag); }
    catch (error) { return i.reply({ content: error.message || "I could not assign manager roles.", flags: EPHEMERAL }); }
    data.teams[roleId] = { managerid: userId, staff: { assistant_manager: null, player_manager: null } };
    saveData(data);
    return i.update({ components: [panel("TEAM REGISTERED", "**" + role.name + "** is now registered.\\nManager: <@" + userId + ">.", [r(b("Back to teams", "league:teams"), b("League hub", "league:home"))], 0x57f287)] });
  }
  if (id === "league:team-select") {
    const roleId = i.values[0], team = data.teams[roleId], role = i.guild.roles.cache.get(roleId);
    if (!team || !role) return i.reply({ content: "That team no longer exists.", flags: EPHEMERAL });
    return i.update({ components: [panel(role.name, "**Manager:** " + (team.managerid ? "<@" + team.managerid + ">" : "Vacant"), [r(b("Roster", "league:roster:" + roleId, ButtonStyle.Primary), b("Add player", "league:add-player:" + roleId, ButtonStyle.Success), b("Release player", "league:release-player:" + roleId, ButtonStyle.Danger)), r(b("Change manager", "league:manager-change:" + roleId), b("Disband team", "league:disband:" + roleId, ButtonStyle.Danger)), r(b("Back to teams", "league:teams"))])] });
  }
  if (id.startsWith("league:roster:")) {
    const roleId = id.split(":")[2], role = i.guild.roles.cache.get(roleId), team = data.teams[roleId];
    if (!role || !team) return i.reply({ content: "That team no longer exists.", flags: EPHEMERAL });
    try { await ensureGuildMembers(i.guild); }
    catch { return i.reply({ content: "I could not load the server member list. Check the Server Members intent.", flags: EPHEMERAL }); }
    const players = getRosterPlayers(role, team);
    const body = players.length ? players.map((member, index) => (index + 1) + ". " + member).join("\\n") : "No players are currently on this team.";
    return i.reply({ components: [panel(role.name.toUpperCase() + " • ROSTER", "**Manager:** " + (team.managerid ? "<@" + team.managerid + ">" : "Vacant") + "\\n**Players:** " + players.length + "/" + getRosterLimit(data, i.guild.id) + "\\n\\n" + body, [r(b("Close", "league:teams"))])], flags: V2 | EPHEMERAL });
  }
  if (id.startsWith("league:add-player:")) {
    const roleId = id.split(":")[2];
    if (!data.teams[roleId] || !i.guild.roles.cache.has(roleId)) return i.reply({ content: "That team no longer exists.", flags: EPHEMERAL });
    return i.reply({ components: [panel("ADD PLAYER", "Select a member to add to this team.", [r(new UserSelectMenuBuilder().setCustomId("league:add-player-select:" + roleId).setPlaceholder("Select player").setMinValues(1).setMaxValues(1))])], flags: V2 | EPHEMERAL });
  }
  if (id.startsWith("league:add-player-select:")) {
    const roleId = id.split(":")[2], role = i.guild.roles.cache.get(roleId), team = data.teams[roleId], userId = i.values[0];
    const member = await i.guild.members.fetch(userId).catch(() => null);
    if (!role || !team || !member || member.user.bot || member.roles.cache.has(roleId) || findTeamAccess(data, userId) || Object.keys(data.teams).some(otherId => otherId !== roleId && member.roles.cache.has(otherId))) return i.reply({ content: "That member cannot be added to this team.", flags: EPHEMERAL });
    await ensureGuildMembers(i.guild).catch(() => null);
    if (isRosterFull(role, team, getRosterLimit(data, i.guild.id))) return i.reply({ content: "This team has reached its roster limit.", flags: EPHEMERAL });
    if (!member.manageable || !role.editable) return i.reply({ content: "I cannot manage that member or team role. Check role hierarchy and Manage Roles.", flags: EPHEMERAL });
    try { await member.roles.add(role, "Player added by " + i.user.tag); }
    catch { return i.reply({ content: "I could not add that member. Check Manage Roles and role hierarchy.", flags: EPHEMERAL }); }
    return i.reply({ content: member.user.tag + " was added to " + role.name + ".", flags: EPHEMERAL });
  }
  if (id.startsWith("league:release-player:")) {
    const roleId = id.split(":")[2];
    if (!data.teams[roleId] || !i.guild.roles.cache.has(roleId)) return i.reply({ content: "That team no longer exists.", flags: EPHEMERAL });
    return i.reply({ components: [panel("RELEASE PLAYER", "Select a player to release from this team.", [r(new UserSelectMenuBuilder().setCustomId("league:release-player-select:" + roleId).setPlaceholder("Select player").setMinValues(1).setMaxValues(1))])], flags: V2 | EPHEMERAL });
  }
  if (id.startsWith("league:release-player-select:")) {
    const roleId = id.split(":")[2], role = i.guild.roles.cache.get(roleId), team = data.teams[roleId], userId = i.values[0];
    const member = await i.guild.members.fetch(userId).catch(() => null);
    if (!role || !team || !member || !member.roles.cache.has(roleId) || userId === team.managerid || Object.values(team.staff).includes(userId)) return i.reply({ content: "That member is not a releasable player on this team.", flags: EPHEMERAL });
    if (!member.manageable || !role.editable) return i.reply({ content: "I cannot manage that member or team role. Check role hierarchy and Manage Roles.", flags: EPHEMERAL });
    try { await member.roles.remove(role, "Player released by " + i.user.tag); }
    catch { return i.reply({ content: "I could not release that player. Check Manage Roles and role hierarchy.", flags: EPHEMERAL }); }
    return i.reply({ content: member.user.tag + " was released from " + role.name + ".", flags: EPHEMERAL });
  }
  if (id.startsWith("league:manager-change:")) {
    const roleId = id.split(":")[2];
    return i.reply({ components: [panel("CHANGE MANAGER", "Select the replacement team manager.", [r(new UserSelectMenuBuilder().setCustomId("league:manager-set:" + roleId).setPlaceholder("Select manager").setMinValues(1).setMaxValues(1)), r(b("Cancel", "league:teams"))])], flags: V2 | EPHEMERAL });
  }
  if (id.startsWith("league:manager-set:")) {
    const roleId = id.split(":")[2], team = data.teams[roleId], role = i.guild.roles.cache.get(roleId), userId = i.values[0];
    const member = await i.guild.members.fetch(userId).catch(() => null);
    if (!team || !role || !member || member.user.bot || team.managerid === userId || findTeamAccess(data, userId) || Object.keys(data.teams).some(otherId => otherId !== roleId && member.roles.cache.has(otherId))) return i.reply({ content: "That manager selection is invalid or already holds a team position.", flags: EPHEMERAL });
    try { await assignManagerRoles(member, role, data, "Team manager changed by " + i.user.tag); }
    catch (error) { return i.reply({ content: error.message || "I could not assign manager roles.", flags: EPHEMERAL }); }
    const previous = team.managerid; team.managerid = userId; saveData(data);
    if (previous) await removeFormerManagerRoles(i.guild, previous, role, data, "Removed after manager change by " + i.user.tag);
    return i.update({ components: [panel("MANAGER UPDATED", "<@" + userId + "> now manages **" + role.name + "**.", [r(b("Back to teams", "league:teams"), b("League hub", "league:home"))], 0x57f287)] });
  }
  if (id.startsWith("league:disband:")) {
    const roleId = id.split(":")[2], role = i.guild.roles.cache.get(roleId);
    if (!data.teams[roleId] || !role) return i.reply({ content: "That team no longer exists.", flags: EPHEMERAL });
    return i.reply({ components: [panel("CONFIRM DISBAND", "This removes the team from the league and its team role from every member. This cannot be undone.", [r(b("Confirm disband", "league:disband-confirm:" + roleId, ButtonStyle.Danger), b("Cancel", "league:teams"))], 0xed4245)], flags: V2 | EPHEMERAL });
  }
  if (id.startsWith("league:disband-confirm:")) {
    const roleId = id.split(":")[2], role = i.guild.roles.cache.get(roleId), team = data.teams[roleId];
    if (!role || !team) return i.reply({ content: "That team no longer exists.", flags: EPHEMERAL });
    if (!role.editable) return i.reply({ content: "I cannot manage that team role. Check role position and Manage Roles.", flags: EPHEMERAL });
    await ensureGuildMembers(i.guild).catch(() => null);
    const removed = [];
    for (const member of [...role.members.values()]) {
      try { await member.roles.remove(role, "Team disbanded by " + i.user.tag); removed.push(member); }
      catch {
        for (const restored of removed) await restored.roles.add(role, "Rolling back incomplete team disband").catch(() => null);
        return i.reply({ content: "I could not remove the team role from every member. The team remains registered and completed removals were rolled back.", flags: EPHEMERAL });
      }
    }
    delete data.teams[roleId]; saveData(data);
    if (team.managerid) await removeFormerManagerRoles(i.guild, team.managerid, role, data, "Team disbanded by " + i.user.tag);
    if (team.staff.assistant_manager) await removeAssistantManagerRoleIfUnused(i.guild, team.staff.assistant_manager, data, "Team disbanded by " + i.user.tag);
    if (team.staff.player_manager) await removePlayerManagerRoleIfUnused(i.guild, team.staff.player_manager, data, "Team disbanded by " + i.user.tag);
    return i.update({ components: [panel("TEAM DISBANDED", "**" + role.name + "** has been removed from the league.", [r(b("Back to teams", "league:teams"), b("League hub", "league:home"))], 0x57f287)] });
  }
  if (id === "league:matches") return update(matchesView(i.guild, data));
  if (id === "league:standings") return update(standingsView(i.guild, data));
  if (id === "league:disputes") return update(disputesView(i.guild, data));
  if (id === "league:review") return staff ? update(reviewView(i.guild, data)) : i.reply({ content: "Only league staff can access this panel.", flags: EPHEMERAL });
  if (id === "league:create") {
    if (!staff) return i.reply({ content: "Only league staff can create fixtures.", flags: EPHEMERAL });
    const roles = Object.keys(data.teams).map(x => i.guild.roles.cache.get(x)).filter(Boolean).slice(0, 25);
    if (roles.length < 2) return i.reply({ content: "Register at least two teams first.", flags: EPHEMERAL });
    return i.reply({ components: [panel("CREATE FIXTURE", "Select exactly two registered teams.", [r(new StringSelectMenuBuilder().setCustomId("league:create-teams").setPlaceholder("Select home and away teams").setMinValues(2).setMaxValues(2).addOptions(roles.map(x => ({ label: x.name.slice(0, 100), value: x.id })))), r(b("Cancel", "league:home"))])], flags: V2 | EPHEMERAL });
  }
  if (id === "league:create-teams") {
    if (!staff) return i.reply({ content: "Staff only.", flags: EPHEMERAL });
    if (i.values[0] === i.values[1]) return i.reply({ content: "A team cannot play itself.", flags: EPHEMERAL });
    return i.showModal(modal("league:fixture:" + i.values.join(":"), "Create fixture", [{ id: "date", label: "Date and time with timezone", max: 80 }, { id: "notes", label: "Fixture notes", long: true, max: 500 }]));
  }
  if (id === "league:match") return update(matchView(i.guild, data, Number(i.values[0]), i.user.id, staff));
  if (id.startsWith("league:result:")) {
    const m = s.matches.find(x => x.id === Number(id.split(":")[2]));
    if (!m || m.status !== "scheduled") return i.reply({ content: "Only a scheduled match can receive a result.", flags: EPHEMERAL });
    return i.showModal(modal("league:result-submit:" + m.id, "Submit match result", [{ id: "home", label: "Home team score", max: 2, required: true }, { id: "away", label: "Away team score", max: 2, required: true }, { id: "evidence", label: "Evidence link (optional)", max: 500 }]));
  }
  if (id.startsWith("league:dispute:")) {
    const m = s.matches.find(x => x.id === Number(id.split(":")[2]));
    if (!m || m.status === "approved") return i.reply({ content: "Only a non-final match can be disputed.", flags: EPHEMERAL });
    return i.showModal(modal("league:dispute-submit:" + m.id, "Open match dispute", [{ id: "reason", label: "Reason for dispute", long: true, max: 1000, required: true }, { id: "evidence", label: "Evidence link(s)", max: 500 }]));
  }
  if (id.startsWith("league:approve:") || id.startsWith("league:reject:")) {
    if (!staff) return i.reply({ content: "Only league staff can decide results.", flags: EPHEMERAL });
    const m = s.matches.find(x => x.id === Number(id.split(":")[2]));
    if (!m || m.status !== "pending") return i.reply({ content: "This result is no longer awaiting review.", flags: EPHEMERAL });
    if (id.startsWith("league:approve:") && s.disputes.some(d => d.matchId === m.id && d.status === "open")) return i.reply({ content: "This result cannot be approved while an open dispute exists for the match.", flags: EPHEMERAL });
    if (id.startsWith("league:approve:")) { m.status = "approved"; m.approvedBy = i.user.id; m.approvedAt = Date.now(); }
    else { m.status = "scheduled"; m.score = null; m.submittedBy = null; m.evidence = ""; }
    saveData(data); return update(matchView(i.guild, data, m.id, i.user.id));
  }
  if (id === "league:review-match") return staff ? update(matchView(i.guild, data, Number(i.values[0]), i.user.id, true)) : i.reply({ content: "Staff only.", flags: EPHEMERAL });
  if (id === "league:dispute-select" || id === "league:review-dispute") return id === "league:review-dispute" && !staff ? i.reply({ content: "Staff only.", flags: EPHEMERAL }) : update(disputeView(i.guild, data, Number(i.values[0])));
  if (id.startsWith("league:uphold:") || id.startsWith("league:close:")) {
    if (!staff) return i.reply({ content: "Only league staff can decide disputes.", flags: EPHEMERAL });
    const d = s.disputes.find(x => x.id === Number(id.split(":")[2]));
    if (!d || d.status !== "open") return i.reply({ content: "This dispute is already closed.", flags: EPHEMERAL });
    d.status = id.startsWith("league:uphold:") ? "upheld" : "rejected"; d.resolvedBy = i.user.id; d.resolvedAt = Date.now();
    if (d.status === "upheld") { const m = s.matches.find(x => x.id === d.matchId); if (m) { m.status = "scheduled"; m.score = null; m.submittedBy = null; m.evidence = ""; } }
    saveData(data); return update(reviewView(i.guild, data));
  }
  if (i.isModalSubmit() && id.startsWith("league:fixture:")) {
    if (!staff) return i.reply({ content: "Staff only.", flags: EPHEMERAL });
    const parts = id.split(":"), home = parts[2], away = parts[3];
    if (!i.guild.roles.cache.has(home) || !i.guild.roles.cache.has(away)) return i.reply({ content: "A selected team no longer exists.", flags: EPHEMERAL });
    const m = { id: s.nextMatchId++, home, away, date: i.fields.getTextInputValue("date").trim(), notes: i.fields.getTextInputValue("notes").trim(), status: "scheduled", createdBy: i.user.id, createdAt: Date.now(), score: null };
    s.matches.push(m); saveData(data);
    return i.reply({ components: [panel("FIXTURE CREATED", "Match #" + m.id + " • <@&" + home + "> vs <@&" + away + ">\n**Date:** " + (m.date || "Not scheduled"), [r(b("View matches", "league:matches"), b("League hub", "league:home"))], 0x57f287)], flags: V2 | EPHEMERAL });
  }
  if (i.isModalSubmit() && id.startsWith("league:result-submit:")) {
    const m = s.matches.find(x => x.id === Number(id.split(":")[2]));
    if (!m || !managerFor(data, i.user.id, m) || m.status !== "scheduled") return i.reply({ content: "You are not authorized to submit this result.", flags: EPHEMERAL });
    const home = Number(i.fields.getTextInputValue("home")), away = Number(i.fields.getTextInputValue("away"));
    if (!Number.isInteger(home) || !Number.isInteger(away) || home < 0 || away < 0 || home > 99 || away > 99) return i.reply({ content: "Scores must be whole numbers between 0 and 99.", flags: EPHEMERAL });
    m.score = { home, away }; m.submittedBy = i.user.id; m.evidence = i.fields.getTextInputValue("evidence").trim(); m.status = "pending"; m.submittedAt = Date.now(); saveData(data);
    return i.reply({ components: [panel("RESULT SUBMITTED", "The score for match #" + m.id + " is pending staff approval. It will not affect standings until approved.", [r(b("League hub", "league:home"))], 0x57f287)], flags: V2 | EPHEMERAL });
  }
  if (i.isModalSubmit() && id.startsWith("league:dispute-submit:")) {
    const m = s.matches.find(x => x.id === Number(id.split(":")[2]));
    if (!m || !managerFor(data, i.user.id, m) || m.status === "approved") return i.reply({ content: "You are not authorized to dispute this match.", flags: EPHEMERAL });
    if (s.disputes.some(d => d.matchId === m.id && d.status === "open")) return i.reply({ content: "There is already an open dispute for this match.", flags: EPHEMERAL });
    const reason = i.fields.getTextInputValue("reason").trim();
    if (reason.length < 10) return i.reply({ content: "Please provide at least 10 characters of detail.", flags: EPHEMERAL });
    const d = { id: s.nextDisputeId++, matchId: m.id, manager: i.user.id, reason, evidence: i.fields.getTextInputValue("evidence").trim(), status: "open", createdAt: Date.now() };
    s.disputes.push(d); saveData(data);
    return i.reply({ components: [panel("DISPUTE SUBMITTED", "Dispute #" + d.id + " for match #" + m.id + " has been sent to league staff.", [r(b("League hub", "league:home"))], 0x57f287)], flags: V2 | EPHEMERAL });
  }
  return false;
}
module.exports = { command, handleInteraction };
