const { startQueuePlayback } = require("../playback");
const queue = require("../queue");
const { getActiveConnection } = require("../voiceManager");

module.exports = {
  name: "skip",
  description: "Skips the currently playing song.",
  async execute(client, interaction) {
    const currentSong = queue.getCurrentSong();
    if (!currentSong) {
      await interaction.reply("There is no song currently playing.");
      return;
    }

    const connection = getActiveConnection();
    if (!connection) {
      await interaction.reply({
        content: "Not connected to a voice channel.",
        ephemeral: true,
      });
      return;
    }

    currentSong.stop();
    queue.skip();

    const nextSong = queue.getCurrentSong();
    if (nextSong) {
      const playing = await startQueuePlayback(client, connection);
      await interaction.reply(`Skipped to: **${playing?.title || nextSong.title}**`);
    } else {
      await interaction.reply(
        `Skipped: **${currentSong.title}**. Queue is now empty.`,
      );
    }
  },
};
