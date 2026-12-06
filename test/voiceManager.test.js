const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test, mock } = require("node:test");
const vm = require("node:vm");

function setup(channelId) {
  const statuses = {
    Ready: "ready",
    Signalling: "signalling",
    Connecting: "connecting",
  };
  const makeConnection = (id) => ({
    joinConfig: { channelId: id },
    state: { status: statuses.Ready },
    destroy: mock.fn(),
    on: mock.fn(),
    off: mock.fn(),
    rejoin: mock.fn(),
  });
  let connection = channelId ? makeConnection(channelId) : undefined;
  const originalConnection = connection;
  const joinVoiceChannel = mock.fn(({ channelId: id }) => {
    connection = makeConnection(id);
    return connection;
  });
  const entersState = mock.fn(async (value) => value);
  const disconnect = mock.fn(async () => {});
  const guild = {
    id: "guild",
    voiceAdapterCreator: () => {},
    members: {
      me: {
        voice: { channelId, disconnect },
        permissions: { has: () => true },
      },
    },
    client: { guilds: { fetch: mock.fn(async () => guild) } },
  };
  const module = { exports: {} };
  vm.runInNewContext(
    readFileSync(require.resolve("../src/voiceManager"), "utf8"),
    {
      module,
      require(name) {
        if (name === "@discordjs/voice") {
          return {
            joinVoiceChannel,
            getVoiceConnection: () => connection,
            entersState,
            VoiceConnectionStatus: statuses,
          };
        }
        if (name === "discord.js") {
          return { PermissionsBitField: { Flags: { MoveMembers: 1 } } };
        }
        throw new Error(`Unexpected module: ${name}`);
      },
      console,
      setInterval,
      clearInterval,
      setTimeout: (callback) => callback(),
    },
  );
  return {
    ...module.exports,
    guild,
    originalConnection,
    joinVoiceChannel,
    entersState,
    disconnect,
  };
}

test("reuses the same voice connection across song requests", async () => {
  const context = setup("music");
  for (let request = 0; request < 2; request++) {
    const connection = await context.connectToVoiceChannel(context.guild, {
      id: "music",
    });
    assert.equal(connection, context.originalConnection);
    assert.equal(context.getActiveConnection(), connection);
  }
  assert.equal(context.originalConnection.destroy.mock.callCount(), 0);
  assert.equal(context.disconnect.mock.callCount(), 0);
  assert.equal(context.joinVoiceChannel.mock.callCount(), 0);
  assert.equal(context.guild.client.guilds.fetch.mock.callCount(), 0);
  assert.equal(context.entersState.mock.callCount(), 2);
});

test("creates a voice connection when none exists", async () => {
  const context = setup();
  const connection = await context.connectToVoiceChannel(context.guild, {
    id: "music",
  });
  assert.equal(connection.joinConfig.channelId, "music");
  assert.equal(context.getActiveConnection(), connection);
  assert.equal(context.joinVoiceChannel.mock.callCount(), 1);
  assert.equal(context.disconnect.mock.callCount(), 0);
});

test("replaces the connection when switching voice channels", async () => {
  const context = setup("old-channel");
  const connection = await context.connectToVoiceChannel(context.guild, {
    id: "music",
  });
  assert.notEqual(connection, context.originalConnection);
  assert.equal(connection.joinConfig.channelId, "music");
  assert.equal(context.originalConnection.destroy.mock.callCount(), 1);
  assert.equal(context.disconnect.mock.callCount(), 1);
  assert.equal(context.joinVoiceChannel.mock.callCount(), 1);
});
