// Game Discord bot + API (v2)
// Features: account linking, linked role, moderation, /profile, /stats
//
// Env vars:
//   DISCORD_TOKEN      (required) bot token
//   API_KEY            (required) long random text, same as in Unity
//   LINKED_ROLE_ID     (optional) role given to linked players
//   WEBSITE_URL, ITCH_URL, TIKTOK_URL, YOUTUBE_URL  (optional) links for /links and friends
//   DATA_DIR           (optional) folder to save links in, e.g. /data if you add a Railway Volume

const fs = require('fs');
const path = require('path');
const express = require('express');
const {
  Client, Events, GatewayIntentBits, SlashCommandBuilder, PermissionFlagsBits,
  MessageFlags, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');

const TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const API_KEY = (process.env.API_KEY || '').trim();
const LINKED_ROLE_ID = (process.env.LINKED_ROLE_ID || '').trim();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || '.';
const DB_FILE = path.join(DATA_DIR, 'links.json');
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusing 0/O/1/I

// ---------- status (shown at your server's web address) ----------
const startedAt = Date.now();
const status = { bot: null, guilds: 0, commandsPerServer: {}, errors: [] };

function problem(text, err) {
  console.error(text, err || '');
  const line = err ? `${text} ${err.message || err}` : text;
  if (!status.errors.includes(line)) status.errors.push(line);
  if (status.errors.length > 10) status.errors.shift();
}

process.on('unhandledRejection', e => problem('Unhandled error:', e));
process.on('uncaughtException', e => problem('Crash prevented:', e));

// ---------- storage ----------
let links = {};
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) links = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} catch (e) {
  problem('Could not read links file, starting empty:', e);
}

function save() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(links, null, 2)); }
  catch (e) { problem('Could not save links:', e); }
}

const pending = new Map(); // code -> { playerId, expires }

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

// ---------- links (set the URLs as variables in Railway) ----------
const LINKS = [
  { name: 'website', label: 'Website', url: (process.env.WEBSITE_URL || '').trim() },
  { name: 'itch',    label: 'itch.io', url: (process.env.ITCH_URL || '').trim() },
  { name: 'tiktok',  label: 'TikTok',  url: (process.env.TIKTOK_URL || '').trim() },
  { name: 'youtube', label: 'YouTube', url: (process.env.YOUTUBE_URL || '').trim() },
];
const validUrl = u => /^https?:\/\/\S+$/i.test(u);
const linkButton = l => new ButtonBuilder().setLabel(l.label).setStyle(ButtonStyle.Link).setURL(l.url);

// ---------- commands ----------
const commands = [
  new SlashCommandBuilder()
    .setName('link').setDescription('Link your Discord account to the game')
    .addStringOption(o => o.setName('code').setDescription('The code shown in the game').setRequired(true)),
  new SlashCommandBuilder()
    .setName('unlink').setDescription('Unlink your Discord account from the game'),
  new SlashCommandBuilder()
    .setName('profile').setDescription('Show a linked game profile')
    .addUserOption(o => o.setName('user').setDescription('Whose profile (default: you)')),
  new SlashCommandBuilder()
    .setName('stats').setDescription('Show game stats')
    .addUserOption(o => o.setName('user').setDescription('Whose stats (default: you)')),
  new SlashCommandBuilder()
    .setName('kick').setDescription('Kick a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .addUserOption(o => o.setName('user').setDescription('Who to kick').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder()
    .setName('ban').setDescription('Ban a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .addUserOption(o => o.setName('user').setDescription('Who to ban').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder()
    .setName('timeout').setDescription('Mute a member for a while')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Who to mute').setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('How long').setRequired(true).setMinValue(1).setMaxValue(40320))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder()
    .setName('untimeout').setDescription('Remove a mute')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Who to unmute').setRequired(true)),
].map(c => c.toJSON());

commands.push(
  new SlashCommandBuilder().setName('links').setDescription('Get all of our links').toJSON(),
  ...LINKS.map(l =>
    new SlashCommandBuilder().setName(l.name).setDescription(`Get the ${l.label} link`).toJSON()),
);

// ---------- Discord bot ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

// Commands are registered per server, so they show up instantly
// and can't clash with your app's own "launch" command.
async function registerCommands(guild) {
  try {
    const set = await guild.commands.set(commands);
    status.commandsPerServer[guild.name] = set.size;
    console.log(`Registered ${set.size} commands in ${guild.name}`);
  } catch (e) {
    let hint = '';
    if (e.code === 50001) hint = ' (Missing access: re-invite the bot with the applications.commands scope)';
    problem(`Could not register commands in ${guild.name}:`, e.message + hint);
  }
}

client.once(Events.ClientReady, async () => {
  status.bot = client.user.tag;
  status.guilds = client.guilds.cache.size;
  console.log(`Bot online as ${client.user.tag}`);
  for (const guild of client.guilds.cache.values()) await registerCommands(guild);
});

client.on(Events.GuildCreate, async guild => {
  status.guilds = client.guilds.cache.size;
  await registerCommands(guild);
});

// ----- Linked role helpers -----
async function addLinkedRole(member) {
  if (!LINKED_ROLE_ID) return true;
  try { await member.roles.add(LINKED_ROLE_ID); return true; }
  catch (e) { problem('Could not give linked role:', e); return false; }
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

async function handle(interaction) {
  const quiet = text => interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
  const name = interaction.commandName;

  // ----- Links -----
  const single = LINKS.find(l => l.name === name);
  if (single) {
    if (!validUrl(single.url)) return quiet(`The ${single.label} link isn't set up yet.`);
    return interaction.reply({
      content: `Here's our ${single.label}:`,
      components: [new ActionRowBuilder().addComponents(linkButton(single))],
    });
  }

  if (name === 'links') {
    const ready = LINKS.filter(l => validUrl(l.url));
    if (ready.length === 0) return quiet('The links aren\'t set up yet.');
    return interaction.reply({
      content: 'Here are all of our links:',
      components: [new ActionRowBuilder().addComponents(ready.map(linkButton))],
    });
  }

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
      (roleOk ? '' : '\n(I couldn\'t give you the linked role. Ask an admin to move my role above it.)'));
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
    const why = cantModerate(interaction, target, 'kickable');
    if (why) return quiet(why);
    await target.kick(`${reason} (by ${interaction.user.tag})`);
    return interaction.reply(`Kicked **${target.user.username}**. Reason: ${reason}`);
  }

  if (name === 'ban') {
    const user = interaction.options.getUser('user');
    const target = interaction.options.getMember('user'); // null if they left
    const reason = interaction.options.getString('reason') || 'No reason given';
    if (target) {
      const why = cantModerate(interaction, target, 'bannable');
      if (why) return quiet(why);
    }
    await interaction.guild.members.ban(user, { reason: `${reason} (by ${interaction.user.tag})` });
    return interaction.reply(`Banned **${user.username}**. Reason: ${reason}`);
  }

  if (name === 'timeout') {
    const target = interaction.options.getMember('user');
    const minutes = interaction.options.getInteger('minutes');
    const reason = interaction.options.getString('reason') || 'No reason given';
    const why = cantModerate(interaction, target, 'moderatable');
    if (why) return quiet(why);
    await target.timeout(minutes * 60 * 1000, `${reason} (by ${interaction.user.tag})`);
    return interaction.reply(`Muted **${target.user.username}** for ${minutes} minute(s). Reason: ${reason}`);
  }

  if (name === 'untimeout') {
    const target = interaction.options.getMember('user');
    const why = cantModerate(interaction, target, 'moderatable');
    if (why) return quiet(why);
    await target.timeout(null);
    return interaction.reply(`Unmuted **${target.user.username}**.`);
  }
}

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand()) return;
  try {
    await handle(interaction);
  } catch (e) {
    problem(`/${interaction.commandName} failed:`, e);
    const msg = { content: 'Something went wrong. Try again in a moment.', flags: MessageFlags.Ephemeral };
    try {
      if (interaction.replied || interaction.deferred) await interaction.followUp(msg);
      else await interaction.reply(msg);
    } catch { /* ignore */ }
  }
});

// ----- Someone @mentions the bot -----
client.on(Events.MessageCreate, async message => {
  try {
    if (message.author.bot || !message.guild) return;

    // Counts a mention of the bot itself or of its own role
    const mentioned =
      message.mentions.users.has(client.user.id) ||
      message.mentions.roles.some(r => r.tags && r.tags.botId === client.user.id);
    if (!mentioned) return;

    const name = message.author.username;
    await message.reply({
      content: `Hey ${name}! Do /link to link your account!`,
      allowedMentions: { repliedUser: false },
    });
  } catch (e) {
    problem('Mention reply failed:', e);
  }
});

if (!TOKEN) problem('DISCORD_TOKEN is missing. Add it in Railway > Variables.');
client.login(TOKEN).catch(e => problem('Login failed:', e));

// ---------- API for the game ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));

// Simple rate limit: 120 requests per minute per address
const hits = new Map();
setInterval(() => hits.clear(), 60 * 1000);
app.use((req, res, next) => {
  const n = (hits.get(req.ip) || 0) + 1;
  hits.set(req.ip, n);
  if (n > 120) return res.status(429).json({ error: 'slow down' });
  next();
});

// Open your server's web address in a browser to see this (no secrets in it)
app.get('/', (req, res) => {
  res.json({
    ...status,
    keySet: Boolean(API_KEY),
    linkedRoleSet: Boolean(LINKED_ROLE_ID),
    linksSet: LINKS.filter(l => validUrl(l.url)).map(l => l.name),
    uptimeMinutes: Math.round((Date.now() - startedAt) / 60000),
  });
});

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
  entry.stats = { ...(entry.stats || {}), ...clean };
  save();
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`API running on port ${PORT}`));
