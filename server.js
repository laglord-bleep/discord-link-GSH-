// Game Discord bot + API
// Features: account linking, linked role, welcome messages, moderation, /profile, /stats
//
// Env vars:
//   DISCORD_TOKEN      (required) bot token
//   API_KEY            (required) any long random text, same as in Unity
//   LINKED_ROLE_ID     (optional) role given to linked players
//   WELCOME_CHANNEL_ID (optional) channel for welcome messages

const fs = require('fs');
const express = require('express');
const {
  Client, GatewayIntentBits, SlashCommandBuilder, PermissionFlagsBits,
  MessageFlags, EmbedBuilder,
} = require('discord.js');

const TOKEN = process.env.DISCORD_TOKEN;
const API_KEY = process.env.API_KEY;
const LINKED_ROLE_ID = process.env.LINKED_ROLE_ID;
const WELCOME_CHANNEL_ID = process.env.WELCOME_CHANNEL_ID;
const PORT = process.env.PORT || 3000;
const DB_FILE = 'links.json';
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ---------- storage ----------
let links = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : {};
const pending = new Map(); // code -> { playerId, expires }
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(links, null, 2));

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
  } while (pending.has(code));
  return code;
}

function findByDiscordId(discordId) {
  for (const playerId of Object.keys(links)) {
    if (links[playerId].id === discordId) return { playerId, entry: links[playerId] };
  }
  return null;
}

setInterval(() => {
  const now = Date.now();
  for (const [code, p] of pending) if (p.expires < now) pending.delete(code);
}, 60 * 1000);

// ---------- status (visible at your server's web address) ----------
const status = { bot: null, commandsRegistered: 0, error: null };
process.on('unhandledRejection', e => {
  console.error(e);
  status.error = String((e && e.message) || e);
});

// ---------- Discord bot ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers], // GuildMembers = welcome messages
});

const commands = [
  new SlashCommandBuilder()
    .setName('link').setDescription('Link your Discord account to the game')
    .addStringOption(o => o.setName('code').setDescription('The code shown in the game').setRequired(true))
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('unlink').setDescription('Unlink your Discord account from the game')
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('profile').setDescription('Show a linked game profile')
    .addUserOption(o => o.setName('user').setDescription('Whose profile (default: you)')),
  new SlashCommandBuilder()
    .setName('stats').setDescription('Show game stats')
    .addUserOption(o => o.setName('user').setDescription('Whose stats (default: you)')),
  new SlashCommandBuilder()
    .setName('kick').setDescription('Kick a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers).setDMPermission(false)
    .addUserOption(o => o.setName('user').setDescription('Who to kick').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder()
    .setName('ban').setDescription('Ban a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers).setDMPermission(false)
    .addUserOption(o => o.setName('user').setDescription('Who to ban').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder()
    .setName('timeout').setDescription('Mute a member for a while')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers).setDMPermission(false)
    .addUserOption(o => o.setName('user').setDescription('Who to mute').setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('How long').setRequired(true).setMinValue(1).setMaxValue(40320))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder()
    .setName('untimeout').setDescription('Remove a mute')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers).setDMPermission(false)
    .addUserOption(o => o.setName('user').setDescription('Who to unmute').setRequired(true)),
].map(c => c.toJSON());

client.once('ready', async () => {
  status.bot = client.user.tag;
  try {
    const set = await client.application.commands.set(commands);
    status.commandsRegistered = set.size;
  } catch (e) {
    status.error = 'Command registration failed: ' + e.message;
    console.error(e);
  }
  console.log(`Bot online as ${client.user.tag}`);
});

// ----- Welcome messages -----
client.on('guildMemberAdd', async member => {
  const channel =
    (WELCOME_CHANNEL_ID && member.guild.channels.cache.get(WELCOME_CHANNEL_ID)) ||
    member.guild.systemChannel;
  if (!channel) return;
  channel.send(`Welcome to the server, ${member}! Get the code in the game and type \`/link\` to link your account.`)
    .catch(() => {});
});

// ----- Linked role helpers -----
async function addLinkedRole(member) {
  if (!LINKED_ROLE_ID) return true;
  try { await member.roles.add(LINKED_ROLE_ID); return true; } catch { return false; }
}

async function removeLinkedRole(entry) {
  if (!LINKED_ROLE_ID || !entry.guildId) return;
  try {
    const guild = await client.guilds.fetch(entry.guildId);
    const member = await guild.members.fetch(entry.id);
    await member.roles.remove(LINKED_ROLE_ID);
  } catch { /* member left or no permission */ }
}

// ----- Moderation checks -----
function cantModerate(interaction, target, flag) {
  if (!target) return 'That person isn\'t in this server.';
  if (target.id === interaction.user.id) return 'You can\'t do that to yourself.';
  if (!target[flag]) return 'I can\'t do that to them (their role is above mine, or I\'m missing permission).';
  const owner = interaction.guild.ownerId === interaction.user.id;
  if (!owner && target.roles.highest.position >= interaction.member.roles.highest.position)
    return 'Their role is the same or higher than yours.';
  return null;
}

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  const quiet = text => interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
  const name = interaction.commandName;

  // ----- Linking -----
  if (name === 'link') {
    const code = interaction.options.getString('code').toUpperCase().trim();
    const entry = pending.get(code);
    if (!entry || entry.expires < Date.now())
      return quiet('That code is invalid or expired. Restart the game to get a new one.');

    // One game profile per Discord account
    const old = findByDiscordId(interaction.user.id);
    if (old) delete links[old.playerId];

    links[entry.playerId] = {
      id: interaction.user.id,
      username: interaction.user.globalName || interaction.user.username,
      avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128, forceStatic: true }),
      guildId: interaction.guildId,
      stats: {},
    };
    pending.delete(code);
    save();

    const roleOk = await addLinkedRole(interaction.member);
    return quiet(`Linked! The game will now show **${links[entry.playerId].username}**.` +
      (roleOk ? '' : '\n(I couldn\'t give you the linked role. Ask an admin to check my permissions.)'));
  }

  if (name === 'unlink') {
    const found = findByDiscordId(interaction.user.id);
    if (!found) return quiet('You have no linked account.');
    await removeLinkedRole(found.entry);
    delete links[found.playerId];
    save();
    return quiet('Unlinked.');
  }

  // ----- Profile & stats -----
  if (name === 'profile' || name === 'stats') {
    const user = interaction.options.getUser('user') || interaction.user;
    const found = findByDiscordId(user.id);
    if (!found) return quiet(`${user.username} hasn't linked their game account.`);

    const embed = new EmbedBuilder().setThumbnail(found.entry.avatarUrl).setColor(0xf5c518);
    const stats = Object.entries(found.entry.stats || {});

    if (name === 'profile') {
      embed.setTitle(found.entry.username).setDescription('Linked game account')
        .addFields({ name: 'Discord', value: `<@${user.id}>`, inline: true });
      for (const [k, v] of stats.slice(0, 3)) embed.addFields({ name: k, value: String(v), inline: true });
    } else {
      embed.setTitle(`${found.entry.username}'s stats`);
      if (stats.length === 0) embed.setDescription('No stats yet. Play the game!');
      for (const [k, v] of stats.slice(0, 24)) embed.addFields({ name: k, value: String(v), inline: true });
    }
    return interaction.reply({ embeds: [embed] });
  }

  // ----- Moderation -----
  if (name === 'kick') {
    const target = interaction.options.getMember('user');
    const reason = interaction.options.getString('reason') || 'No reason given';
    const problem = cantModerate(interaction, target, 'kickable');
    if (problem) return quiet(problem);
    await target.kick(`${reason} (by ${interaction.user.tag})`);
    return interaction.reply(`Kicked **${target.user.username}**. Reason: ${reason}`);
  }

  if (name === 'ban') {
    const user = interaction.options.getUser('user');
    const target = interaction.options.getMember('user'); // may be null if they left
    const reason = interaction.options.getString('reason') || 'No reason given';
    if (target) {
      const problem = cantModerate(interaction, target, 'bannable');
      if (problem) return quiet(problem);
    }
    await interaction.guild.members.ban(user, { reason: `${reason} (by ${interaction.user.tag})` });
    return interaction.reply(`Banned **${user.username}**. Reason: ${reason}`);
  }

  if (name === 'timeout') {
    const target = interaction.options.getMember('user');
    const minutes = interaction.options.getInteger('minutes');
    const reason = interaction.options.getString('reason') || 'No reason given';
    const problem = cantModerate(interaction, target, 'moderatable');
    if (problem) return quiet(problem);
    await target.timeout(minutes * 60 * 1000, `${reason} (by ${interaction.user.tag})`);
    return interaction.reply(`Muted **${target.user.username}** for ${minutes} minute(s). Reason: ${reason}`);
  }

  if (name === 'untimeout') {
    const target = interaction.options.getMember('user');
    const problem = cantModerate(interaction, target, 'moderatable');
    if (problem) return quiet(problem);
    await target.timeout(null);
    return interaction.reply(`Unmuted **${target.user.username}**.`);
  }
});

client.login(TOKEN).catch(e => {
  status.error = 'Login failed: ' + e.message;
  console.error(e);
});

// ---------- API for the game ----------
const app = express();
app.use(express.json());

// Open your server's web address in a browser to see this
app.get('/', (req, res) => res.json(status));

app.use((req, res, next) => {
  if (API_KEY && req.get('x-api-key') !== API_KEY) return res.status(401).json({ error: 'bad key' });
  next();
});

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(id);

// Game asks for a link code
app.post('/code', (req, res) => {
  const { playerId } = req.body || {};
  if (!validId(playerId)) return res.status(400).json({ error: 'bad playerId' });

  for (const [code, p] of pending) if (p.playerId === playerId) pending.delete(code);
  const code = makeCode();
  pending.set(code, { playerId, expires: Date.now() + CODE_LIFETIME_MS });
  res.json({ code });
});

// Game checks if the player is linked
app.get('/profile/:playerId', (req, res) => {
  const p = validId(req.params.playerId) && links[req.params.playerId];
  if (!p) return res.json({ linked: false });
  res.json({ linked: true, id: p.id, username: p.username, avatarUrl: p.avatarUrl });
});

// Game unlinks
app.delete('/profile/:playerId', async (req, res) => {
  const id = req.params.playerId;
  if (validId(id) && links[id]) {
    await removeLinkedRole(links[id]);
    delete links[id];
    save();
  }
  res.json({ linked: false });
});

// Game sends stats, e.g. { "playerId": "...", "stats": { "notebooks": 7, "wins": 2 } }
app.post('/stats', (req, res) => {
  const { playerId, stats } = req.body || {};
  const entry = validId(playerId) && links[playerId];
  if (!entry) return res.status(404).json({ error: 'not linked' });

  const clean = {};
  for (const [k, v] of Object.entries(stats || {}).slice(0, 20)) {
    if (k.length > 30) continue;
    if (typeof v === 'number' || (typeof v === 'string' && v.length <= 50)) clean[k] = v;
  }
  entry.stats = clean;
  save();
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`API running on port ${PORT}`));
