const { Innertube } = require("youtubei.js");
const {
  ActionRowBuilder,
  StringSelectMenuBuilder,
  escapeMarkdown,
} = require("discord.js");
const { getVoiceConnection, VoiceConnectionStatus } = require("@discordjs/voice");
const queue = require("./queue");
const { startQueuePlayback } = require("./playback");

const CUSTOM_ID = "related-songs";
const MENU_LIFETIME_MS = 2 * 60 * 60 * 1000;
const menus = new Map();
let ytClientPromise;

async function getRelatedSongs(videoId) {
  try {
    ytClientPromise ||= Innertube.create();
    const yt = await ytClientPromise;
    const info = await yt.getInfo(videoId);
    const songs = [];
    const seen = new Set([videoId]);

    for (let page = 0; page < 3; page++) {
      for (const video of info.watch_next_feed ?? []) {
        let id;
        let title;
        let duration = null;
        if (video.type === "CompactVideo") {
          if (video.is_live) continue;
          id = video.video_id;
          title = video.title?.toString();
          duration = video.duration?.seconds || null;
        } else if (video.type === "LockupView" && video.content_type === "VIDEO") {
          id = video.content_id;
          title = video.metadata?.title?.toString();
          const durationText = (video.content_image?.overlays ?? [])
            .flatMap((overlay) => Array.from(overlay.badges ?? []))
            .map((badge) => badge.text)
            .find((text) => /^\d+(?::[0-5]\d){1,2}$/.test(text ?? ""));
          if (durationText) {
            duration = durationText.split(":")
              .reduce((seconds, part) => seconds * 60 + Number(part), 0);
          }
        }
        if (!id || !title || seen.has(id)) continue;
        if (!Number.isFinite(duration) || duration < 60 || duration > 360) continue;
        seen.add(id);
        songs.push({
          id,
          title,
          duration,
          url: `https://www.youtube.com/watch?v=${id}`,
        });
        if (songs.length === 5) return songs;
      }
      if (!info.wn_has_continuation || page === 2) break;
      await info.getWatchNextContinuation();
    }
    return songs;
  } catch (error) {
    ytClientPromise = null;
    throw error;
  }
}

function menuComponents(songs) {
  if (!songs.length) return [];
  return [
    new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(CUSTOM_ID)
        .setPlaceholder("Select songs to add to the queue")
        .setMinValues(1)
        .setMaxValues(songs.length)
        .addOptions(songs.map((song) => ({
          label: song.title.slice(0, 100),
          value: song.id,
        }))),
    ),
  ];
}

async function showRecommendations(client, connection, song) {
  if (!song.textChannelId) return;
  const videoId = new URL(song.url).searchParams.get("v");
  const songs = await getRelatedSongs(videoId);
  const channel = await client.channels.fetch(song.textChannelId);
  // A slow lookup must not post suggestions after this song has ended.
  if (queue.getCurrentSong() !== song || song.stopped) return;
  const heading = `YouTube suggestions for **${escapeMarkdown(song.title.slice(0, 150))}**`;
  const message = await channel.send({
    content: songs.length
      ? `${heading}`
      : `${heading}\nYouTube did not return any related videos between 1 and 6 minutes long.`,
    components: menuComponents(songs),
    allowedMentions: { parse: [] },
  });
  if (!songs.length) return;
  const timer = setTimeout(() => {
    menus.delete(message.id);
    message.edit({ components: [] }).catch((error) => {
      console.warn("Could not disable expired suggestions:", error.message);
    });
  }, MENU_LIFETIME_MS);
  timer.unref();
  menus.set(message.id, {
    songs,
    message,
    timer,
    guildId: connection.joinConfig.guildId,
  });
}

async function handleRecommendationSelection(interaction) {
  const menu = menus.get(interaction.message.id);
  if (!menu || menu.guildId !== interaction.guildId) {
    await interaction.reply({
      content: "These suggestions have expired.",
      ephemeral: true,
    });
    return;
  }
  const connection = getVoiceConnection(interaction.guildId);
  const member = interaction.guild.members.cache.get(interaction.user.id);
  if (
    !connection ||
    connection.state.status !== VoiceConnectionStatus.Ready ||
    !member?.voice?.channelId ||
    member.voice.channelId !== connection.joinConfig.channelId
  ) {
    await interaction.reply({
      content: "Join my current voice channel to add suggestions to the queue.",
      ephemeral: true,
    });
    return;
  }

  await interaction.deferUpdate();
  if (menus.get(interaction.message.id) !== menu) {
    await interaction.followUp({
      content: "These suggestions have expired.",
      ephemeral: true,
    });
    return;
  }
  if (queue.getCurrentSong()?.stopped) queue.skip();
  // Claim selections synchronously before any further awaits so simultaneous clicks cannot add duplicates.
  const selected = menu.songs.filter((song) => interaction.values.includes(song.id));
  const queuedUrls = new Set(queue.getSongs().map((song) => song.url));
  const added = selected.filter((song) => !queuedUrls.has(song.url));
  const Song = require("./song");
  for (const song of added) {
    queue.enqueue(
      new Song({
        ...song,
        requestedBy: interaction.user.tag,
        textChannelId: interaction.channelId,
      }),
    );
  }
  menu.songs = menu.songs.filter((song) => !interaction.values.includes(song.id));
  if (!menu.songs.length) {
    clearTimeout(menu.timer);
    menus.delete(interaction.message.id);
  }
  // Start playback even if updating the suggestion message fails.
  await Promise.all([
    startQueuePlayback(interaction.client, connection),
    menu.message.edit({ components: menuComponents(menu.songs) }),
  ]);
  await interaction.followUp({
    content: added.length
      ? `Added to queue: ${added.map((song) => escapeMarkdown(song.title.slice(0, 100))).join(", ")}`
      : "Those songs have already been added to the queue.",
    ephemeral: true,
    allowedMentions: { parse: [] },
  });
}

module.exports = {
  CUSTOM_ID,
  getRelatedSongs,
  showRecommendations,
  handleRecommendationSelection,
};
