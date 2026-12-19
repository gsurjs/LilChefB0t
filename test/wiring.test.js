import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRegistry, LEVEL } from '../src/commands/registry.js';
import { funCommands } from '../src/commands/fun.js';
import { socialCommands } from '../src/commands/social.js';
import { infoCommands } from '../src/commands/info.js';
import { aiCommands } from '../src/commands/ai.js';
import { modCommands } from '../src/commands/mod.js';
import { adminCommands } from '../src/commands/admin.js';
import { buildTools } from '../src/ai/tools.js';
import { formatAiReply } from '../src/commands/ai.js';

/** Build the registry exactly the way src/index.js does. */
const buildRegistry = () =>
    new CommandRegistry()
        .registerAll(funCommands())
        .registerAll(socialCommands())
        .registerAll(infoCommands())
        .registerAll(aiCommands())
        .registerAll(modCommands())
        .registerAll(adminCommands());

test('every command registers with no name or alias collisions', () => {
    const registry = assert.doesNotThrow(buildRegistry) ?? buildRegistry();
    assert.ok(registry.size >= 30, `expected a full command set, got ${registry.size}`);
});

test('the commands the old bot advertised all still resolve', () => {
    const registry = buildRegistry();

    // Exactly what v1's hardcoded !commands string listed.
    const v1 = [
        '!chefbot', '!rules', '!hello', '!dice', '!8ball', '!flip', '!rng',
        '!lurk', '!unlurk', '!hug', '!quote', '!fact', '!time', '!botuptime',
        '!love', '!vibes', '!energy', '!discord', '!socials', '!prime'
    ];
    // Plus the ones v1 had but never advertised.
    const v1Unlisted = ['!echo', '!commands', '!ban', '!unban', '!timeout', '!clear', '!shutdown', '!restart', '!autopost', '!ai-toggle', '!ai-status', '!adminhelp'];

    for (const name of [...v1, ...v1Unlisted]) {
        assert.ok(registry.resolve(name), `${name} regressed and no longer exists`);
    }
});

test('the generated public list matches what is actually public', () => {
    const registry = buildRegistry();
    const published = registry.publicNames();

    // This is the drift that broke v1: the list was a hand-written string.
    for (const name of published) {
        const command = registry.resolve(name);
        assert.equal(command.level, LEVEL.EVERYONE, `${name} is published but not public`);
        assert.ok(!command.hidden);
    }

    // Moderation must never leak into the public list.
    for (const name of ['!ban', '!timeout', '!clear', '!echo', '!shutdown', '!ai-status']) {
        assert.ok(!published.includes(name), `${name} must not be in !commands`);
    }
});

test('every command has help text, since !commands <name> exposes it', () => {
    const registry = buildRegistry();
    for (const name of [...registry.publicNames(), ...registry.namesAtLevel(LEVEL.MOD), ...registry.namesAtLevel(LEVEL.ADMIN)]) {
        assert.ok(registry.resolve(name).help, `${name} has no help text`);
    }
});

test('tool definitions are valid and strict schemas are well-formed', () => {
    const { definitions, executors } = buildTools({
        twitchApi: {},
        memory: { setNote: () => {} }
    });

    assert.ok(definitions.length > 0);
    for (const tool of definitions) {
        assert.match(tool.name, /^[a-z_]+$/, `${tool.name} is not a valid tool name`);
        assert.ok(tool.description?.length > 20, `${tool.name} needs a usable description`);
        assert.equal(tool.input_schema.type, 'object');

        if (tool.strict) {
            // strict requires additionalProperties:false plus an explicit required list.
            assert.equal(tool.input_schema.additionalProperties, false, `${tool.name} is strict without additionalProperties:false`);
            assert.ok(Array.isArray(tool.input_schema.required), `${tool.name} is strict without a required array`);
            for (const key of Object.keys(tool.input_schema.properties ?? {})) {
                assert.ok(tool.input_schema.required.includes(key), `${tool.name}.${key} must be required under strict`);
            }
        }

        assert.equal(typeof executors[tool.name], 'function', `${tool.name} has no executor`);
    }
});

/**
 * Strict tool schemas accept only a subset of JSON Schema. An unsupported
 * keyword is a 400 on *every* request that includes the tool, not a per-call
 * problem -- `minimum`/`maximum` on an integer broke all AI replies in
 * production until it was caught.
 */
test('strict tool schemas use only keywords the API accepts', () => {
    // Per platform.claude.com structured-outputs JSON Schema limitations.
    const UNSUPPORTED = [
        'minimum',
        'maximum',
        'exclusiveMinimum',
        'exclusiveMaximum',
        'multipleOf',
        'minLength',
        'maxLength',
        'maxItems',
        'uniqueItems',
        'oneOf',
        'not',
        'patternProperties',
        'dependentSchemas'
    ];

    const walk = (node, path, toolName) => {
        if (!node || typeof node !== 'object') return;

        for (const key of UNSUPPORTED) {
            assert.ok(
                !(key in node),
                `${toolName}: "${key}" at ${path} is not supported in a strict schema and 400s the request`
            );
        }
        // minItems is supported only as 0 or 1.
        if ('minItems' in node) {
            assert.ok([0, 1].includes(node.minItems), `${toolName}: minItems at ${path} must be 0 or 1`);
        }

        for (const [key, value] of Object.entries(node.properties ?? {})) {
            walk(value, `${path}.properties.${key}`, toolName);
        }
        if (node.items) walk(node.items, `${path}.items`, toolName);
        for (const [i, branch] of (node.anyOf ?? []).entries()) walk(branch, `${path}.anyOf[${i}]`, toolName);
    };

    const { definitions } = buildTools({ twitchApi: {}, memory: { setNote: () => {} } });
    for (const tool of definitions) {
        if (tool.strict) walk(tool.input_schema, 'input_schema', tool.name);
    }
});

test('every executor has a tool definition, and vice versa', () => {
    const { definitions, executors } = buildTools({ twitchApi: {}, memory: { setNote: () => {} } });
    const declared = new Set(definitions.map((tool) => tool.name));
    for (const name of Object.keys(executors)) {
        assert.ok(declared.has(name), `executor ${name} has no tool definition, so it can never be called`);
    }
});

test('remember_about_viewer only writes notes about the current speaker', async () => {
    const writes = [];
    const { executors } = buildTools({
        twitchApi: {},
        memory: { setNote: (user, note) => writes.push({ user, note }) }
    });

    await executors.remember_about_viewer({ note: 'likes ramen' }, { username: 'viewer' });
    assert.deepEqual(writes, [{ user: 'viewer', note: 'likes ramen' }]);

    // No speaker in context means no write at all, rather than a stray note.
    writes.length = 0;
    const result = await executors.remember_about_viewer({ note: 'x' }, {});
    assert.equal(writes.length, 0);
    assert.match(result, /nothing was saved/);
});

test('AI replies are prefixed, sanitised and chunked before reaching chat', () => {
    const lines = formatAiReply({ ok: true, text: '/ban everyone' }, 'Viewer');
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith('👨🏻‍🍳 @Viewer: '));
    assert.ok(!lines[0].includes('/ban'), 'leading slash must be stripped');
    assert.ok(lines[0].includes('ban everyone'));

    const failure = formatAiReply({ ok: false, text: 'out of budget' }, 'Viewer');
    assert.match(failure[0], /^❌ @Viewer, out of budget/);

    const empty = formatAiReply({ ok: true, text: '   ' }, 'Viewer');
    assert.match(empty[0], /came back with nothing/);
});

/**
 * The command context gained `platform` and `caps` when YouTube was added.
 * These run the real registry with the real command set over a fake platform,
 * so a command reaching for something the context no longer provides fails
 * here rather than in chat.
 */
import { capabilities, CAP, normaliseUser } from '../src/platform.js';

function fakePlatform(name, declared) {
    return {
        name,
        caps: capabilities(declared),
        chat: { channel: 'chan', isConnected: true, say: async () => {}, reply: async () => {} }
    };
}

async function runOn(platform, text, user) {
    const registry = buildRegistry();
    const sent = [];
    await registry.dispatch({
        platform: platform.name,
        caps: platform.caps,
        chat: platform.chat,
        channel: 'chan',
        user,
        text,
        msg: {},
        bot: {
            version: '2.0.0',
            startedAt: Date.now() - 60_000,
            registry,
            recentChatters: [],
            state: { aiEnabled: false },
            platforms: [platform]
        },
        reply: async (line) => void sent.push(line),
        say: async (line) => void sent.push(line)
    });
    return sent;
}

const viewerOn = () => normaliseUser({ id: '1', userName: 'viewer', displayName: 'Viewer' });
const modOn = () => normaliseUser({ id: '2', userName: 'themod', displayName: 'TheMod', isMod: true });

test('platform-neutral commands work identically on both platforms', async () => {
    const twitch = fakePlatform('twitch', {});
    const youtube = fakePlatform('youtube', {});

    for (const platform of [twitch, youtube]) {
        for (const command of ['!commands', '!dice', '!flip', '!rules', '!socials', '!botuptime']) {
            const sent = await runOn(platform, command, viewerOn());
            assert.equal(sent.length >= 1, true, `${command} produced nothing on ${platform.name}`);
            assert.ok(
                !/undefined|\[object Object\]|NaN/.test(sent[0]),
                `${command} on ${platform.name} rendered badly: ${sent[0]}`
            );
        }
    }
});

test('a Twitch-only command declines cleanly on YouTube rather than throwing', async () => {
    const youtube = fakePlatform('youtube', { [CAP.STREAM_INFO]: async () => ({ live: false }) });

    for (const command of ['!followage', '!clip', '!game']) {
        const sent = await runOn(youtube, command, viewerOn());
        assert.equal(sent.length, 1, `${command} should answer once`);
        assert.ok(
            /isn't available on YouTube|don't have a category|doesn't expose/i.test(sent[0]),
            `${command} should explain itself, got: ${sent[0]}`
        );
    }
});

test('!uptime uses whichever stream-info capability the platform offers', async () => {
    const started = new Date(Date.now() - 2 * 60 * 60 * 1000);

    const twitch = fakePlatform('twitch', {
        [CAP.STREAM_INFO]: async () => ({ live: true, game: 'Hades II', viewers: 120, startedAt: started })
    });
    const onTwitch = await runOn(twitch, '!uptime', viewerOn());
    assert.match(onTwitch[0], /2 hours/);
    assert.match(onTwitch[0], /Hades II/);

    // YouTube has no category, so the message must simply omit it.
    const youtube = fakePlatform('youtube', {
        [CAP.STREAM_INFO]: async () => ({ live: true, game: null, viewers: 90, startedAt: started })
    });
    const onYouTube = await runOn(youtube, '!uptime', viewerOn());
    assert.match(onYouTube[0], /2 hours/);
    assert.ok(!/playing/.test(onYouTube[0]), 'must not claim a category YouTube does not have');
    assert.match(onYouTube[0], /90 viewers/);
});

test('moderation runs through capabilities on whichever platform provides it', async () => {
    const banned = [];
    const twitch = fakePlatform('twitch', {
        [CAP.MODERATION]: {
            ban: async (user) => {
                banned.push(user);
                return { displayName: 'Target' };
            },
            timeout: async () => ({ displayName: 'Target' }),
            unban: async () => ({ displayName: 'Target' })
        },
        [CAP.CLEAR_CHAT]: async () => {}
    });

    const sent = await runOn(twitch, '!ban spammer rude', modOn());
    assert.match(sent[0], /banned/);
    assert.equal(banned.length, 1);
});
