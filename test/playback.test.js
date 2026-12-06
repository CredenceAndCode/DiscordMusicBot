const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { test, mock } = require("node:test");
const vm = require("node:vm");

const statuses = {
  Idle: "idle",
  Playing: "playing",
  Paused: "paused",
  AutoPaused: "autopaused",
  Buffering: "buffering",
};
const source = readFileSync(require.resolve("../src/playback"), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSong({ status = statuses.Idle, stopped = false, startup } = {}) {
  const player = new EventEmitter();
  player.state = { status };
  player.idle = () => {
    player.state = { status: statuses.Idle };
    player.emit(statuses.Idle);
  };
  const song = {
    player,
    stopped,
    playSongInDiscord: mock.fn(async (...args) => {
      if (startup) await startup(...args);
      player.state = { status: statuses.Playing };
    }),
    stop: mock.fn(() => {
      song.stopped = true;
      player.idle();
    }),
  };
  return song;
}

function setup(...songs) {
  const queue = {
    songs,
    getCurrentSong: () => queue.songs[0] || null,
    skip: mock.fn(() => queue.songs.shift()),
    clear: () => { queue.songs = []; },
  };
  const module = { exports: {} };
  const errors = mock.fn();
  vm.runInNewContext(source, {
    module,
    require(name) {
      if (name === "@discordjs/voice") return { AudioPlayerStatus: statuses };
      if (name === "./queue") return queue;
      throw new Error(`Unexpected module: ${name}`);
    },
    console: { error: errors },
  }, { filename: require.resolve("../src/playback") });
  const client = {};
  const connection = {};
  return {
    queue,
    errors,
    client,
    connection,
    start: () => module.exports.startQueuePlayback(client, connection),
  };
}

test("empty queue returns null and permits later idle startup", async () => {
  const context = setup();
  assert.equal(await context.start(), null);
  const song = makeSong();
  context.queue.songs.push(song);
  assert.equal(await context.start(), song);
  const args = song.playSongInDiscord.mock.calls[0].arguments;
  assert.equal(args.length, 2);
  assert.equal(args[0], context.client);
  assert.equal(args[1], context.connection);
  assert.equal(song.playSongInDiscord.mock.callCount(), 1);
  assert.equal(song.player.listenerCount(statuses.Idle), 1);
  assert.equal(context.queue.skip.mock.callCount(), 0);
});

test("four natural completions play in order and drain the queue", async () => {
  const songs = Array.from({ length: 4 }, () => makeSong());
  const { start, queue, errors } = setup(...songs);
  assert.equal(await start(), songs[0]);
  for (let index = 0; index < songs.length; index++) {
    const song = songs[index];
    assert.equal(queue.getCurrentSong(), song);
    assert.equal(song.playSongInDiscord.mock.callCount(), 1);
    for (const pending of songs.slice(index + 1)) {
      assert.equal(pending.playSongInDiscord.mock.callCount(), 0);
    }
    song.player.idle();
    await flush();
    assert.equal(queue.skip.mock.callCount(), index + 1);
    assert.equal(song.player.listenerCount(statuses.Idle), 0);
  }
  assert.deepEqual(queue.songs, []);
  assert.equal(await start(), null);
  assert.equal(errors.mock.callCount(), 0);
  for (const song of songs) assert.equal(song.stop.mock.callCount(), 0);
});

for (const status of [statuses.Playing, statuses.Paused, statuses.AutoPaused, statuses.Buffering]) {
  test(`${status} head and pending songs are untouched`, async () => {
    const current = makeSong({ status });
    const pending = makeSong();
    const { start, queue } = setup(current, pending);
    assert.equal(await start(), current);
    assert.equal(await start(), current);
    assert.deepEqual(queue.songs, [current, pending]);
    assert.equal(queue.skip.mock.callCount(), 0);
    for (const song of [current, pending]) {
      assert.equal(song.playSongInDiscord.mock.callCount(), 0);
      assert.equal(song.stop.mock.callCount(), 0);
      assert.equal(song.player.listenerCount(statuses.Idle), 0);
    }
  });
}

test("discards stopped heads but preserves pending songs", async () => {
  const stopped = [makeSong({ stopped: true }), makeSong({ stopped: true })];
  const next = makeSong();
  const pending = makeSong();
  const { start, queue } = setup(...stopped, next, pending);
  assert.equal(await start(), next);
  assert.deepEqual(queue.songs, [next, pending]);
  assert.equal(queue.skip.mock.callCount(), 2);
  for (const song of [...stopped, pending]) {
    assert.equal(song.playSongInDiscord.mock.callCount(), 0);
    assert.equal(song.stop.mock.callCount(), 0);
  }
  assert.equal(next.playSongInDiscord.mock.callCount(), 1);
});

test("concurrent callers share one delayed startup", async () => {
  const gate = deferred();
  const song = makeSong({ startup: () => gate.promise });
  const { start, queue } = setup(song);
  const first = start();
  const second = start();
  assert.equal(first, second);
  assert.equal(song.playSongInDiscord.mock.callCount(), 1);
  assert.equal(song.player.listenerCount(statuses.Idle), 0);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [song, song]);
  assert.equal(await start(), song);
  assert.equal(song.playSongInDiscord.mock.callCount(), 1);
  assert.equal(song.player.listenerCount(statuses.Idle), 1);
  assert.equal(queue.skip.mock.callCount(), 0);
});

test("startup failure stops and removes the failed song exactly once, then plays successor", async () => {
  const failure = new Error("startup failed");
  const failed = makeSong({ startup: () => { throw failure; } });
  const successor = makeSong();
  const pending = makeSong();
  const { start, queue, errors } = setup(failed, successor, pending);
  assert.equal(await start(), successor);
  assert.equal(failed.playSongInDiscord.mock.callCount(), 1);
  assert.equal(failed.stop.mock.callCount(), 1);
  assert.equal(queue.skip.mock.callCount(), 1);
  assert.equal(queue.skip.mock.calls[0].result, failed);
  assert.deepEqual(queue.songs, [successor, pending]);
  assert.equal(successor.playSongInDiscord.mock.callCount(), 1);
  assert.equal(pending.playSongInDiscord.mock.callCount(), 0);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(errors.mock.calls[0].arguments[1], failure);
});

test("final startup failure rejects shared callers and clears the lock for retry", async () => {
  const gate = deferred();
  const failure = new Error("last song failed");
  const failed = makeSong({ startup: () => gate.promise });
  const { start, queue } = setup(failed);
  const first = start();
  const second = start();
  assert.equal(first, second);
  const rejected = [first, second].map((promise) =>
    assert.rejects(promise, (error) => error === failure));
  gate.reject(failure);
  await Promise.all(rejected);
  assert.equal(failed.stop.mock.callCount(), 1);
  assert.equal(queue.skip.mock.callCount(), 1);
  assert.deepEqual(queue.songs, []);
  const retry = makeSong();
  queue.songs.push(retry);
  assert.equal(await start(), retry);
  assert.equal(retry.playSongInDiscord.mock.callCount(), 1);
});

test("manual skip and stale idle callbacks do not shift the successor", async () => {
  const current = makeSong();
  const successor = makeSong();
  const pending = makeSong();
  const { start, queue } = setup(current, successor, pending);
  await start();
  const staleIdle = current.player.listeners(statuses.Idle)[0];
  current.stop();
  queue.skip();
  assert.equal(await start(), successor);
  staleIdle();
  current.player.idle();
  await flush();
  assert.deepEqual(queue.songs, [successor, pending]);
  assert.equal(queue.skip.mock.callCount(), 1);
  assert.equal(successor.playSongInDiscord.mock.callCount(), 1);
  assert.equal(pending.playSongInDiscord.mock.callCount(), 0);
});

test("stop leaves pending songs untouched until restart; stale idle cannot skip them", async () => {
  const current = makeSong();
  const pending = makeSong();
  const { start, queue } = setup(current, pending);
  await start();
  const staleIdle = current.player.listeners(statuses.Idle)[0];
  current.stop();
  staleIdle();
  await flush();
  assert.deepEqual(queue.songs, [current, pending]);
  assert.equal(queue.skip.mock.callCount(), 0);
  assert.equal(pending.playSongInDiscord.mock.callCount(), 0);
  assert.equal(await start(), pending);
  staleIdle();
  await flush();
  assert.deepEqual(queue.songs, [pending]);
  assert.equal(queue.skip.mock.callCount(), 1);
  assert.equal(pending.playSongInDiscord.mock.callCount(), 1);
});

test("replayed natural idle callback cannot double shift", async () => {
  const current = makeSong();
  const successor = makeSong();
  const pending = makeSong();
  const { start, queue } = setup(current, successor, pending);
  await start();
  const staleIdle = current.player.listeners(statuses.Idle)[0];
  current.player.idle();
  staleIdle();
  await flush();
  staleIdle();
  await flush();
  assert.deepEqual(queue.songs, [successor, pending]);
  assert.equal(queue.skip.mock.callCount(), 1);
  assert.equal(successor.playSongInDiscord.mock.callCount(), 1);
  assert.equal(pending.playSongInDiscord.mock.callCount(), 0);
});

test("queue replacement during startup stops stale song and plays the new head", async () => {
  const gate = deferred();
  const stale = makeSong({ startup: () => gate.promise });
  const abandoned = makeSong();
  const replacement = makeSong();
  const pending = makeSong();
  const { start, queue } = setup(stale, abandoned);
  const starting = start();
  queue.clear();
  queue.songs.push(replacement, pending);
  assert.equal(start(), starting);
  gate.resolve();
  assert.equal(await starting, replacement);
  assert.equal(stale.stop.mock.callCount(), 1);
  assert.equal(stale.player.listenerCount(statuses.Idle), 0);
  stale.player.idle();
  await flush();
  assert.deepEqual(queue.songs, [replacement, pending]);
  assert.equal(queue.skip.mock.callCount(), 0);
  assert.equal(replacement.playSongInDiscord.mock.callCount(), 1);
  assert.equal(abandoned.playSongInDiscord.mock.callCount(), 0);
  assert.equal(pending.playSongInDiscord.mock.callCount(), 0);
});
