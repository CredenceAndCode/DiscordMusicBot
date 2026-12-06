const { AudioPlayerStatus } = require("@discordjs/voice");
const queue = require("./queue");

let starting = null;

function startQueuePlayback(client, connection) {
  if (starting) return starting;
  starting = (async () => {
    while (queue.getCurrentSong()) {
      const song = queue.getCurrentSong();
      if (song.stopped) {
        queue.skip();
        continue;
      }
      if (song.player && song.player.state.status !== AudioPlayerStatus.Idle) {
        return song;
      }
      try {
        await song.playSongInDiscord(client, connection);
      } catch (error) {
        song.stop();
        if (queue.getCurrentSong() === song) queue.skip();
        if (!queue.getCurrentSong()) throw error;
        console.error("Could not play queued song; trying the next:", error);
        continue;
      }
      if (queue.getCurrentSong() !== song || song.stopped) {
        song.stop();
        continue;
      }
      song.player.once(AudioPlayerStatus.Idle, () => {
        if (song.stopped || queue.getCurrentSong() !== song) return;
        queue.skip();
        // Wait for any in-flight startup before advancing again.
        Promise.resolve(starting)
          .then(() => startQueuePlayback(client, connection))
          .catch((error) => console.error("Could not advance the queue:", error));
      });
      return song;
    }
    return null;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

module.exports = { startQueuePlayback };
