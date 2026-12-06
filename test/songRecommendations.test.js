const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { PassThrough, Readable } = require("node:stream");
const { test, mock } = require("node:test");
const vm = require("node:vm");

function setup(t, recommend = async () => {}) {
  const streams = [];
  t.after(() => streams.forEach((stream) => stream.destroy()));
  const makeStream = () => {
    const stream = new PassThrough();
    streams.push(stream);
    return stream;
  };
  const spawn = mock.fn(() => {
    const child = new EventEmitter();
    child.pid = 123;
    child.stdout = makeStream();
    child.stderr = makeStream();
    child.kill = mock.fn();
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  class FFmpeg extends PassThrough {
    constructor() {
      super();
      streams.push(this);
    }
  }
  const statuses = { Idle: "idle", Playing: "playing", Paused: "paused" };
  const player = new EventEmitter();
  player.state = { status: statuses.Idle };
  player.play = mock.fn();
  const connection = { subscribe: mock.fn(() => ({ unsubscribe: mock.fn() })) };
  const client = { channels: {} };
  const showRecommendations = mock.fn(recommend);
  const warn = mock.fn();
  const module = { exports: {} };
  vm.runInNewContext(readFileSync(require.resolve("../src/song"), "utf8"), {
    module,
    require(name) {
      if (name === "@discordjs/voice") {
        return {
          createAudioPlayer: () => player,
          createAudioResource: (stream) => ({ stream }),
          NoSubscriberBehavior: { Pause: "pause" },
          AudioPlayerStatus: statuses,
          StreamType: { Raw: "raw" },
        };
      }
      if (name === "stream") return { Readable };
      if (name === "child_process") return { spawn };
      if (name === "prism-media") return { FFmpeg };
      if (name === "youtubei.js") return { Innertube: {} };
      if (name === "@distube/ytdl-core") return {};
      if (name === "./recommendations") return { showRecommendations };
      throw new Error(`Unexpected module: ${name}`);
    },
    process: { env: {} },
    console: { log: mock.fn(), error: mock.fn(), warn },
  });
  const Song = module.exports;
  const song = new Song({
    title: "Original song",
    url: "https://www.youtube.com/watch?v=original",
    requestedBy: "listener",
    textChannelId: "original-text-channel",
  });
  return {
    song, client, connection, player, statuses, showRecommendations, warn, spawn,
    transition(status) {
      const oldState = player.state;
      player.state = { status };
      player.emit("stateChange", oldState, player.state);
      player.emit(status, oldState, player.state);
    },
  };
}

test("new Song preserves the originating textChannelId", (t) => {
  const { song } = setup(t);
  assert.equal(song.textChannelId, "original-text-channel");
});

test("starting playback does not request recommendations before Playing", async (t) => {
  const context = setup(t);
  const { song, client, connection, player, showRecommendations, spawn } = context;
  await song.playSongInDiscord(client, connection);

  assert.equal(spawn.mock.callCount(), 1);
  assert.equal(player.play.mock.callCount(), 1);
  assert.equal(connection.subscribe.mock.calls[0].arguments[0], player);
  assert.equal(showRecommendations.mock.callCount(), 0);
});

test("Playing requests recommendations once with the original objects across transitions", async (t) => {
  const context = setup(t);
  const { song, client, connection, statuses, showRecommendations } = context;
  await song.playSongInDiscord(client, connection);

  context.transition(statuses.Playing);
  assert.equal(showRecommendations.mock.callCount(), 1);
  const args = showRecommendations.mock.calls[0].arguments;
  assert.equal(args.length, 3);
  assert.equal(args[0], client);
  assert.equal(args[1], connection);
  assert.equal(args[2], song);

  context.transition(statuses.Paused);
  context.transition(statuses.Playing);
  context.transition(statuses.Playing);
  assert.equal(showRecommendations.mock.callCount(), 1);
});

test("recommendation rejection logs a warning without an unhandled rejection", async (t) => {
  const failure = new Error("recommendations unavailable");
  const context = setup(t, async () => { throw failure; });
  const { song, client, connection, statuses, showRecommendations, warn } = context;
  await song.playSongInDiscord(client, connection);

  assert.doesNotThrow(() => context.transition(statuses.Playing));
  // Cross an event-loop turn so node:test also detects any unhandled rejection.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(showRecommendations.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 1);
  const args = warn.mock.calls[0].arguments;
  assert.equal(args.length, 2);
  assert.equal(args[0], "Could not show YouTube suggestions:");
  assert.equal(args[1], failure.message);
});
