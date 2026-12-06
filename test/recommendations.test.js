const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test, mock } = require("node:test");
const vm = require("node:vm");

const plain = (value) => JSON.parse(JSON.stringify(value));
const compact = (id, extra = {}) => ({
  type: "CompactVideo",
  video_id: id,
  title: { toString: () => `Song ${id}` },
  duration: { seconds: 123 },
  ...extra,
});
const lockup = (id, durationText) => ({
  type: "LockupView",
  content_type: "VIDEO",
  content_id: id,
  metadata: { title: { toString: () => `Song ${id}` } },
  content_image: { overlays: [{ badges: [{ text: durationText }] }] },
});
const related = (id) => ({
  id,
  title: `Song ${id}`,
  duration: 123,
  url: `https://www.youtube.com/watch?v=${id}`,
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(pages = [[compact("a"), compact("b"), compact("c")]]) {
  let page = 0;
  const info = {
    get watch_next_feed() { return pages[page]; },
    get wn_has_continuation() { return page < pages.length - 1; },
    getWatchNextContinuation: mock.fn(async () => { page++; }),
  };
  const youtube = { getInfo: mock.fn(async () => info) };
  const create = mock.fn(async () => youtube);
  const song = {
    url: "https://www.youtube.com/watch?v=current",
    title: "Current *song*",
    textChannelId: "text",
  };
  const state = {
    current: song,
    connection: {
      joinConfig: { guildId: "guild", channelId: "voice" },
      state: { status: "ready" },
    },
  };
  const songs = [];
  const queue = {
    getCurrentSong: mock.fn(() => state.current),
    getSongs: mock.fn(() => songs),
    enqueue: mock.fn((value) => { songs.push(value); }),
    skip: mock.fn(() => {
      const removed = songs.shift();
      state.current = songs[0] || null;
      return removed;
    }),
  };
  const startQueuePlayback = mock.fn(async () => {});
  class Song {
    constructor(data) { Object.assign(this, data); }
  }
  class StringSelectMenuBuilder {
    setCustomId(value) { this.customId = value; return this; }
    setPlaceholder(value) { this.placeholder = value; return this; }
    setMinValues(value) { this.minValues = value; return this; }
    setMaxValues(value) { this.maxValues = value; return this; }
    addOptions(value) { this.options = value; return this; }
  }
  class ActionRowBuilder {
    addComponents(...components) { this.components = components; return this; }
  }
  const escapeMarkdown = mock.fn((text) => text.replace(/[*_]/g, "\\$&"));
  const message = { id: "message", edit: mock.fn(async () => {}) };
  const channel = { send: mock.fn(async () => message) };
  const client = { channels: { fetch: mock.fn(async () => channel) } };
  const timers = [];
  const clearTimeout = mock.fn((timer) => { timer.cleared = true; });
  const module = { exports: {} };
  vm.runInNewContext(readFileSync(require.resolve("../src/recommendations"), "utf8"), {
    module,
    require(name) {
      if (name === "youtubei.js") return { Innertube: { create } };
      if (name === "discord.js") {
        return { ActionRowBuilder, StringSelectMenuBuilder, escapeMarkdown };
      }
      if (name === "@discordjs/voice") {
        return {
          getVoiceConnection: () => state.connection,
          VoiceConnectionStatus: { Ready: "ready" },
        };
      }
      if (name === "./queue") return queue;
      if (name === "./playback") return { startQueuePlayback };
      if (name === "./song") return Song;
      throw new Error(`Unexpected module: ${name}`);
    },
    URL,
    console,
    setTimeout(callback, delay) {
      const timer = { callback, delay, unref: mock.fn() };
      timers.push(timer);
      return timer;
    },
    clearTimeout,
  });
  return {
    ...module.exports,
    info, youtube, create, song, state, songs, queue, Song, startQueuePlayback,
    message, channel, client, timers, clearTimeout,
    show() { return module.exports.showRecommendations(client, state.connection, song); },
    interaction(values = ["a"], channelId = "voice") {
      return {
        client,
        message,
        values,
        guildId: "guild",
        channelId: "selection-text",
        user: { id: "listener", tag: "listener#1234" },
        guild: { members: { cache: new Map([["listener", { voice: { channelId } }]]) } },
        reply: mock.fn(async () => {}),
        deferUpdate: mock.fn(async () => {}),
        followUp: mock.fn(async () => {}),
      };
    },
  };
}

test("related feed accepts CompactVideo and VIDEO LockupView, filtering invalid entries", async () => {
  const context = setup([[
    compact("current"), compact("a"), compact("a"),
    compact("live", { is_live: true }), compact("", {}),
    compact("untitled", { title: null }),
    { type: "CompactPlaylist", video_id: "playlist", title: "Playlist" },
    { type: "LockupView", content_type: "PLAYLIST", content_id: "list", metadata: { title: "List" } },
    { type: "LockupView", content_type: "VIDEO", content_id: "a", metadata: { title: "Duplicate" } },
    lockup("b", "2:03"),
    { type: "LockupView", content_type: "VIDEO", content_id: "missing-title" },
    compact("c", { duration: undefined }),
  ]]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [
    related("a"), related("b"),
  ]);
  assert.equal(context.youtube.getInfo.mock.calls[0].arguments[0], "current");
});

test("CompactVideo suggestions must have a known duration from 60 through 360 seconds inclusive", async () => {
  const context = setup([[
    ...[59, 60, 360, 361, 0, NaN, Infinity, "123"].map((seconds) =>
      compact(String(seconds), { duration: { seconds } })),
    compact("unknown", { duration: undefined }),
  ]]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [
    { ...related("60"), duration: 60 },
    { ...related("360"), duration: 360 },
  ]);
});

test("LockupView suggestions parse duration badges and exclude out-of-range or unknown lengths", async () => {
  const context = setup([[
    ...["0:59", "1:00", "6:00", "6:01", "1:00:00", "LIVE", "bad", "1:99", undefined]
      .map((text) => lockup(String(text), text)),
    { ...lockup("missing-image", "2:03"), content_image: null },
    { ...lockup("missing-badges", "2:03"), content_image: { overlays: [{}] } },
    { ...lockup("extra-badges", "2:03"), content_image: {
      overlays: [{ badges: [{ text: "HD" }] }, { badges: [{ text: "2:03" }] }],
    } },
  ]]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [
    { ...related("1:00"), duration: 60 },
    { ...related("6:00"), duration: 360 },
    related("extra-badges"),
  ]);
});

test("duration filtering continues looking for five eligible suggestions across pages", async () => {
  const context = setup([
    [compact("short", { duration: { seconds: 59 } }), compact("a")],
    [compact("long", { duration: { seconds: 361 } }), compact("b"), compact("c")],
    [compact("unknown", { duration: undefined }), compact("d"), compact("e")],
  ]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [..."abcde"].map(related));
  assert.equal(context.info.getWatchNextContinuation.mock.callCount(), 2);
});

test("related feed stops at five songs without requesting another page", async () => {
  const context = setup([[..."abcdef"].map((id) => compact(id)), [compact("g")]]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [..."abcde"].map(related));
  assert.equal(context.info.getWatchNextContinuation.mock.callCount(), 0);
});

test("related feed follows continuations, deduplicating across pages", async () => {
  const context = setup([
    [compact("a")], [compact("a"), compact("b")],
    [compact("current"), compact("c"), compact("d"), compact("e")],
  ]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [..."abcde"].map(related));
  assert.equal(context.info.getWatchNextContinuation.mock.callCount(), 2);
});

test("related feed examines at most three pages even if more results exist", async () => {
  const context = setup([[compact("a")], [compact("b")], [compact("c")], [compact("d")]]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [..."abc"].map(related));
  assert.equal(context.info.getWatchNextContinuation.mock.callCount(), 2);
});

test("related feed returns fewer than five results and tolerates an absent feed", async () => {
  const context = setup([undefined, [compact("a")]]);
  assert.deepEqual(plain(await context.getRelatedSongs("current")), [related("a")]);
  assert.equal(context.info.getWatchNextContinuation.mock.callCount(), 1);
  assert.deepEqual(plain(await setup([undefined]).getRelatedSongs("current")), []);
});

for (const failure of ["create", "getInfo", "continuation"]) {
  test(`lookup failure in ${failure} rejects and resets the cached YouTube client`, async () => {
    const context = setup([[], [compact("a")]]);
    const error = new Error("lookup failed");
    const target = failure === "create" ? context.create
      : failure === "getInfo" ? context.youtube.getInfo : context.info.getWatchNextContinuation;
    target.mock.mockImplementationOnce(async () => { throw error; });
    await assert.rejects(context.getRelatedSongs("current"), (value) => value === error);
    assert.deepEqual(plain(await context.getRelatedSongs("current")), [related("a")]);
    assert.equal(context.create.mock.callCount(), 2);
    await context.getRelatedSongs("current");
    assert.equal(context.create.mock.callCount(), 2);
  });
}

test("showRecommendations posts a multi-select menu and schedules unreferenced expiry", async () => {
  const context = setup([[compact("a", { title: "a".repeat(120) }), compact("b")]]);
  assert.equal(context.CUSTOM_ID, "related-songs");
  await context.show();
  assert.equal(context.client.channels.fetch.mock.calls[0].arguments[0], "text");
  const payload = context.channel.send.mock.calls[0].arguments[0];
  assert.match(payload.content, /Current \\\*song\\\*/);
  assert.deepEqual(plain(payload.allowedMentions), { parse: [] });
  const menu = payload.components[0].components[0];
  assert.equal(menu.customId, context.CUSTOM_ID);
  assert.equal(menu.minValues, 1);
  assert.equal(menu.maxValues, 2);
  assert.deepEqual(plain(menu.options), [{ label: "a".repeat(100), value: "a" }, { label: "Song b", value: "b" }]);
  assert.equal(context.timers[0].delay, 2 * 60 * 60 * 1000);
  assert.equal(context.timers[0].unref.mock.callCount(), 1);
});

test("showRecommendations reports an empty feed without creating a menu or timer", async () => {
  const context = setup([[]]);
  await context.show();
  const payload = context.channel.send.mock.calls[0].arguments[0];
  assert.match(payload.content, /did not return any related videos/);
  assert.deepEqual(plain(payload.components), []);
  assert.equal(context.timers.length, 0);
});

test("showRecommendations skips songs without a text channel", async () => {
  const context = setup();
  delete context.song.textChannelId;
  await context.show();
  assert.equal(context.create.mock.callCount(), 0);
  assert.equal(context.channel.send.mock.callCount(), 0);
});

for (const change of ["replaced", "stopped"]) {
  test(`showRecommendations suppresses a slow lookup when playback is ${change}`, async () => {
    const context = setup();
    const lookup = deferred();
    context.youtube.getInfo.mock.mockImplementationOnce(() => lookup.promise);
    const showing = context.show();
    if (change === "replaced") context.state.current = {};
    else context.song.stopped = true;
    lookup.resolve(context.info);
    await showing;
    assert.equal(context.channel.send.mock.callCount(), 0);
    assert.equal(context.timers.length, 0);
  });
}

test("same-channel listeners can queue multiple songs and receive the remaining menu", async () => {
  const context = setup();
  await context.show();
  const interaction = context.interaction(["a", "c"]);
  await context.handleRecommendationSelection(interaction);
  assert.equal(interaction.deferUpdate.mock.callCount(), 1);
  assert.equal(interaction.reply.mock.callCount(), 0);
  assert.deepEqual(plain(context.songs), ["a", "c"].map((id) => ({
    ...related(id), requestedBy: "listener#1234", textChannelId: "selection-text",
  })));
  assert.ok(context.songs.every((song) => song instanceof context.Song));
  const menu = context.message.edit.mock.calls[0].arguments[0].components[0].components[0];
  assert.equal(menu.maxValues, 1);
  assert.deepEqual(plain(menu.options), [{ label: "Song b", value: "b" }]);
  assert.deepEqual(plain(interaction.followUp.mock.calls[0].arguments[0]), {
    content: "Added to queue: Song a, Song c", ephemeral: true, allowedMentions: { parse: [] },
  });
  assert.equal(context.clearTimeout.mock.callCount(), 0);
  const remaining = context.interaction(["b"]);
  await context.handleRecommendationSelection(remaining);
  assert.deepEqual(plain(context.message.edit.mock.calls[1].arguments[0]), { components: [] });
  assert.equal(context.clearTimeout.mock.calls[0].arguments[0], context.timers[0]);
  const stale = context.interaction();
  await context.handleRecommendationSelection(stale);
  assert.match(stale.reply.mock.calls[0].arguments[0].content, /expired/);
});

for (const access of ["other channel", "no channel", "missing member", "no connection", "not ready"]) {
  test(`selection denies access with ${access}`, async () => {
    const context = setup();
    await context.show();
    const interaction = context.interaction(["a"], access === "other channel" ? "other" : "voice");
    if (access === "no channel") interaction.guild.members.cache.get("listener").voice.channelId = null;
    if (access === "missing member") interaction.guild.members.cache.clear();
    if (access === "no connection") context.state.connection = undefined;
    if (access === "not ready") context.state.connection.state.status = "connecting";
    await context.handleRecommendationSelection(interaction);
    assert.deepEqual(plain(interaction.reply.mock.calls[0].arguments[0]), {
      content: "Join my current voice channel to add suggestions to the queue.", ephemeral: true,
    });
    assert.equal(interaction.deferUpdate.mock.callCount(), 0);
    assert.equal(context.queue.enqueue.mock.callCount(), 0);
    assert.equal(context.message.edit.mock.callCount(), 0);
  });
}

for (const invalid of ["unknown message", "wrong guild", "expired"]) {
  test(`selection rejects ${invalid} menus`, async () => {
    const context = setup();
    await context.show();
    const interaction = context.interaction();
    if (invalid === "unknown message") interaction.message = { id: "unknown" };
    if (invalid === "wrong guild") interaction.guildId = "other-guild";
    if (invalid === "expired") {
      context.timers[0].callback();
      assert.deepEqual(plain(context.message.edit.mock.calls[0].arguments[0]), { components: [] });
    }
    await context.handleRecommendationSelection(interaction);
    assert.deepEqual(plain(interaction.reply.mock.calls[0].arguments[0]), {
      content: "These suggestions have expired.", ephemeral: true,
    });
    assert.equal(interaction.deferUpdate.mock.callCount(), 0);
    assert.equal(context.queue.enqueue.mock.callCount(), 0);
  });
}

test("already queued songs, duplicate values, repeated submissions and unknown IDs do not enqueue duplicates", async () => {
  const context = setup();
  await context.show();
  context.songs.push({ url: related("a").url });
  const first = context.interaction(["a", "b", "b", "unknown"]);
  await context.handleRecommendationSelection(first);
  assert.equal(context.queue.enqueue.mock.callCount(), 1);
  assert.equal(context.songs[1].id, "b");
  const repeated = context.interaction(["a", "b", "unknown"]);
  await context.handleRecommendationSelection(repeated);
  assert.equal(context.queue.enqueue.mock.callCount(), 1);
  assert.match(repeated.followUp.mock.calls[0].arguments[0].content, /already been added/);
  const menu = context.message.edit.mock.calls[1].arguments[0].components[0].components[0];
  assert.deepEqual(plain(menu.options), [{ label: "Song c", value: "c" }]);
});

test("overlapping concurrent submissions claim songs once before awaiting message edits", async () => {
  const context = setup();
  await context.show();
  const editing = deferred();
  const bothEditing = deferred();
  let edits = 0;
  context.message.edit.mock.mockImplementation(() => {
    if (++edits === 2) bothEditing.resolve();
    return editing.promise;
  });
  const first = context.interaction(["a", "b"]);
  const second = context.interaction(["b", "c"]);
  const submissions = [context.handleRecommendationSelection(first), context.handleRecommendationSelection(second)];
  await bothEditing.promise;
  assert.deepEqual(context.songs.map((song) => song.id), ["a", "b", "c"]);
  assert.equal(context.message.edit.mock.callCount(), 2);
  assert.equal(context.startQueuePlayback.mock.callCount(), 2);
  for (const call of context.startQueuePlayback.mock.calls) {
    assert.deepEqual(Array.from(call.arguments), [context.client, context.state.connection]);
  }
  assert.equal(context.clearTimeout.mock.callCount(), 1);
  editing.resolve();
  await Promise.all(submissions);
  assert.equal(first.followUp.mock.calls[0].arguments[0].content, "Added to queue: Song a, Song b");
  assert.equal(second.followUp.mock.calls[0].arguments[0].content, "Added to queue: Song c");
});

for (const playback of ["absent", "stopped"]) {
  test(`selection enqueues suggestions and starts playback when active playback is ${playback}`, async () => {
    const context = setup();
    await context.show();
    if (playback === "absent") context.state.current = null;
    else {
      context.song.stopped = true;
      context.songs.push(context.song);
    }
    const interaction = context.interaction();
    await context.handleRecommendationSelection(interaction);
    assert.equal(interaction.deferUpdate.mock.callCount(), 1);
    assert.deepEqual(plain(interaction.followUp.mock.calls[0].arguments[0]), {
      content: "Added to queue: Song a", ephemeral: true, allowedMentions: { parse: [] },
    });
    assert.deepEqual(plain(context.songs), [{
      ...related("a"), requestedBy: "listener#1234", textChannelId: "selection-text",
    }]);
    assert.equal(context.queue.enqueue.mock.callCount(), 1);
    assert.equal(context.queue.skip.mock.callCount(), playback === "stopped" ? 1 : 0);
    assert.equal(context.startQueuePlayback.mock.callCount(), 1);
    assert.deepEqual(Array.from(context.startQueuePlayback.mock.calls[0].arguments), [context.client, context.state.connection]);
    assert.equal(context.message.edit.mock.callCount(), 1);
    assert.equal(context.clearTimeout.mock.callCount(), 0);
  });
}

test("stopped head is discarded before deduplication while waiting songs are preserved", async () => {
  const context = setup();
  await context.show();
  const stopped = { ...related("a"), stopped: true };
  const waiting = related("b");
  context.state.current = stopped;
  context.songs.push(stopped, waiting);
  const interaction = context.interaction(["a", "b", "c"]);
  await context.handleRecommendationSelection(interaction);
  assert.equal(context.queue.skip.mock.callCount(), 1);
  assert.equal(context.queue.skip.mock.calls[0].result, stopped);
  assert.equal(context.state.current, waiting);
  assert.equal(context.songs[0], waiting);
  assert.deepEqual(context.songs.map((song) => song.id), ["b", "a", "c"]);
  assert.equal(context.queue.enqueue.mock.callCount(), 2);
  assert.equal(context.startQueuePlayback.mock.callCount(), 1);
  assert.deepEqual(Array.from(context.startQueuePlayback.mock.calls[0].arguments), [context.client, context.state.connection]);
  assert.equal(interaction.followUp.mock.calls[0].arguments[0].content, "Added to queue: Song a, Song c");
});

test("a suggestion message edit failure does not prevent playback startup", async () => {
  const context = setup();
  await context.show();
  context.state.current = null;
  const error = new Error("message edit failed");
  context.message.edit.mock.mockImplementationOnce(async () => { throw error; });
  const interaction = context.interaction();
  await assert.rejects(context.handleRecommendationSelection(interaction), (value) => value === error);
  assert.deepEqual(context.songs.map((song) => song.id), ["a"]);
  assert.equal(context.startQueuePlayback.mock.callCount(), 1);
  assert.deepEqual(Array.from(context.startQueuePlayback.mock.calls[0].arguments), [context.client, context.state.connection]);
  assert.equal(interaction.followUp.mock.callCount(), 0);
});

test("selection must not queue from a menu that expires while deferUpdate is pending", async () => {
  const context = setup();
  await context.show();
  const acknowledgement = deferred();
  const interaction = context.interaction();
  interaction.deferUpdate.mock.mockImplementation(() => acknowledgement.promise);
  const submission = context.handleRecommendationSelection(interaction);
  context.timers[0].callback();
  acknowledgement.resolve();
  await submission;
  assert.equal(context.queue.enqueue.mock.callCount(), 0);
});
