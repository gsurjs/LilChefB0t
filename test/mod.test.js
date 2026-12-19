import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRegistry } from '../src/commands/registry.js';
import { capabilities, CAP } from '../src/platform.js';
import { modCommands } from '../src/commands/mod.js';

const mod = { userName: 'themod', displayName: 'TheMod', isMod: true, isBroadcaster: false, isAdmin: false };

/** Registry wired to a fake capability set that records calls. */
function harness({ fail, platform = 'twitch', caps: override } = {}) {
    const calls = [];
    const target = (user) => ({
        name: String(typeof user === 'string' ? user : user.userName ?? user.id).replace(/^@/, '').toLowerCase(),
        displayName: 'Target'
    });

    const guard = (op, fn) => async (...args) => {
        if (fail) throw fail;
        calls.push({ op, args });
        return fn(...args);
    };

    const declared = override ?? {
        moderation: {
            ban: guard('ban', (user, reason) => target(user)),
            unban: guard('unban', (user) => target(user)),
            timeout: guard('timeout', (user) => target(user))
        },
        clearChat: guard('clear', () => undefined)
    };

    const caps = capabilities(declared);
    const registry = new CommandRegistry().registerAll(modCommands());

    const run = async (text) => {
        const sent = [];
        await registry.dispatch({
            platform,
            caps,
            user: mod,
            text,
            bot: { recentChatters: [] },
            reply: async (line) => void sent.push(line)
        });
        return sent;
    };

    return { run, calls };
}

/** Pull the positional args back out of a recorded call. */
const argsOf = (call) => call.args;

test('!ban calls Helix and reports the ban', async () => {
    const { run, calls } = harness();
    const sent = await run('!ban @Spammer being rude');

    assert.equal(calls[0].op, 'ban');
    assert.equal(argsOf(calls[0])[0], 'spammer');
    assert.equal(argsOf(calls[0])[1], 'being rude');
    assert.match(sent[0], /banned \(being rude\)/);
});

test('!ban with no reason still works', async () => {
    const { run, calls } = harness();
    await run('!ban spammer');
    assert.equal(argsOf(calls[0])[1], '');
});

test('!ban without a target explains the usage instead of calling Helix', async () => {
    const { run, calls } = harness();
    const sent = await run('!ban');

    assert.deepEqual(calls, [], 'no API call on a malformed command');
    assert.match(sent[0], /usage: !ban/);
});

test('!timeout parses every documented duration form', async () => {
    const cases = [
        ['!timeout user 60', 60],
        ['!timeout user 30s', 30],
        ['!timeout user 10m', 600],
        ['!timeout user 1h', 3600],
        ['!timeout user 1d', 86_400],
        ['!timeout user 14d', 1_209_600]
    ];

    for (const [text, expected] of cases) {
        const { run, calls } = harness();
        await run(text);
        assert.equal(argsOf(calls[0])[1], expected, text);
    }
});

test('!timeout defaults to 60 seconds when no duration is given', async () => {
    const { run, calls } = harness();
    await run('!timeout user');
    assert.equal(argsOf(calls[0])[1], 60);
    assert.equal(argsOf(calls[0])[2], '');
});

test('a non-duration second word is treated as the reason, not a duration', async () => {
    const { run, calls } = harness();
    await run('!timeout user spamming links');

    assert.equal(argsOf(calls[0])[1], 60);
    assert.equal(argsOf(calls[0])[2], 'spamming links', 'the reason must not be eaten by duration parsing');
});

test('a duration plus a reason splits correctly', async () => {
    const { run, calls } = harness();
    await run('!timeout user 10m posting spoilers');

    assert.equal(argsOf(calls[0])[1], 600);
    assert.equal(argsOf(calls[0])[2], 'posting spoilers');
});

test('a numeric duration over the Twitch maximum is rejected', async () => {
    const { run, calls } = harness();
    const sent = await run('!timeout user 30d');

    assert.deepEqual(calls, [], 'must not call Helix with an invalid duration');
    assert.match(sent[0], /not a valid duration/);
});

test('!clear sends no confirmation, because the clear is the feedback', async () => {
    const { run, calls } = harness();
    const sent = await run('!clear');

    assert.equal(calls.length, 1);
    assert.equal(calls[0].op, 'clear');
    assert.deepEqual(sent, []);
});

test('a missing scope produces an actionable message, not a stack trace', async () => {
    const { run } = harness({
        fail: new Error('No authorized token holds "moderator:manage:banned_users". Re-run `npm run auth`.')
    });
    const sent = await run('!ban someone');

    assert.match(sent[0], /missing the Twitch permission/);
    assert.match(sent[0], /re-run the auth setup/i);
});

test('an unknown target is reported plainly', async () => {
    const { run } = harness({ fail: new Error('No Twitch user named "ghost"') });
    const sent = await run('!unban ghost');
    assert.match(sent[0], /No Twitch user named "ghost"/);
});

test('an unexpected Helix failure surfaces the reason', async () => {
    const { run } = harness({ fail: new Error('HTTP 503 Service Unavailable') });
    const sent = await run('!ban someone');
    assert.match(sent[0], /Twitch rejected that: HTTP 503/);
});

test('!echo requires an argument and is mod-gated', async () => {
    const { run } = harness();
    assert.match((await run('!echo'))[0], /usage: !echo/);
    assert.equal((await run('!echo hello chat'))[0], '📢 hello chat');

    // A plain viewer must be refused.
    const registry = new CommandRegistry().registerAll(modCommands());
    const sent = [];
    await registry.dispatch({
        user: { userName: 'viewer', displayName: 'Viewer', isMod: false, isBroadcaster: false },
        text: '!echo spam',
        bot: { api: {} },
        reply: async (line) => void sent.push(line)
    });
    assert.match(sent[0], /moderator privileges required/);
});

/**
 * On YouTube the capability set is narrower. A command that cannot run must
 * say so in chat rather than throw, because the alternative is a stack trace
 * in the log and silence in the channel.
 */
test('commands without the capability decline instead of throwing', async () => {
    // YouTube: no bulk clear, and no unban (the API needs a ban resource id
    // that is only returned at ban time).
    const { run, calls } = harness({
        platform: 'youtube',
        caps: {
            moderation: {
                ban: async () => ({ displayName: 'Target' }),
                timeout: async () => ({ displayName: 'Target' }),
                unban: null
            }
        }
    });

    const cleared = await run('!clear');
    assert.match(cleared[0], /isn't available on YouTube/);
    assert.match(cleared[0], /no bulk clear/);

    const unbanned = await run('!unban someone');
    assert.match(unbanned[0], /isn't available on YouTube/);

    assert.deepEqual(calls, [], 'nothing should have reached the API');
});

test('a platform with no moderation at all declines every mod action', async () => {
    const { run } = harness({ platform: 'youtube', caps: {} });

    for (const command of ['!ban someone', '!timeout someone 60', '!clear']) {
        const sent = await run(command);
        assert.match(sent[0], /isn't available on YouTube/, command);
    }
});

test('YouTube moderation resolves a target from recent chatters', async () => {
    const seen = [];
    const caps = capabilities({
        moderation: {
            ban: async (user) => {
                seen.push(user);
                return { displayName: user.displayName };
            },
            timeout: async () => ({ displayName: 'x' }),
            unban: null
        }
    });

    const registry = new CommandRegistry().registerAll(modCommands());
    const sent = [];
    await registry.dispatch({
        platform: 'youtube',
        caps,
        user: mod,
        text: '!ban Spammer',
        bot: {
            recentChatters: [
                { platform: 'youtube', displayName: 'Spammer', id: 'UCspammer', userName: 'ucspammer' }
            ]
        },
        reply: async (line) => void sent.push(line)
    });

    assert.equal(seen.length, 1, 'the ban should have reached the API');
    assert.equal(seen[0].id, 'UCspammer', 'resolved to a channel id, not a name');
    assert.match(sent[0], /banned/);
});

test('YouTube moderation explains when the target has not been seen', async () => {
    const caps = capabilities({
        moderation: { ban: async () => ({ displayName: 'x' }), timeout: async () => ({}), unban: null }
    });

    const registry = new CommandRegistry().registerAll(modCommands());
    const sent = [];
    await registry.dispatch({
        platform: 'youtube',
        caps,
        user: mod,
        text: '!ban ghost',
        bot: { recentChatters: [] },
        reply: async (line) => void sent.push(line)
    });

    assert.match(sent[0], /only moderate someone who has posted recently/);
});
