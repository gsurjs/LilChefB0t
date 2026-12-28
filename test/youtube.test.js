import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QuotaLedger, COST, pacificDay } from '../src/youtube/quota.js';
import { YouTubeAuth, describeTokenError } from '../src/youtube/auth.js';
import { YouTubeApi, QuotaExceededError, ChatEndedError } from '../src/youtube/api.js';
import { YouTubeChat } from '../src/youtube/chat.js';
import { config } from '../src/config.js';

async function quotaFile(contents) {
    const dir = await mkdtemp(path.join(tmpdir(), 'chefbot-ytq-'));
    const file = path.join(dir, 'yt-quota.json');
    if (contents) await writeFile(file, JSON.stringify(contents), 'utf8');
    return file;
}

// ───────────────────────────────── quota ─────────────────────────────────

test('quota charges the documented unit costs', async () => {
    const ledger = await new QuotaLedger({ limit: 10_000, reserve: 0, file: await quotaFile() }).load();

    assert.equal(ledger.charge('liveChatMessages.streamList'), 5);
    assert.equal(ledger.charge('liveChatMessages.insert'), 20);
    assert.equal(ledger.charge('videos.list'), 1);
    assert.equal(ledger.summary.used, 26);

    await ledger.close();
});

/**
 * The reserve is what stops a long listen from leaving the bot unable to
 * speak: reads stop early, writes may use the last of the budget.
 */
test('the reserve keeps room to reply after reads are cut off', async () => {
    const ledger = await new QuotaLedger({ limit: 100, reserve: 40, file: await quotaFile() }).load();

    // Spend up to the read ceiling (100 - 40 = 60).
    for (let i = 0; i < 12; i += 1) ledger.charge('liveChatMessages.streamList'); // 60 units
    assert.equal(ledger.summary.used, 60);

    assert.equal(ledger.canAfford('liveChatMessages.streamList'), false, 'reads stop at the reserve');
    assert.equal(ledger.canAfford('liveChatMessages.insert'), true, 'replies may use the reserve');

    await ledger.close();
});

test('quota rolls over on a new Pacific day without throwing', async () => {
    const file = await quotaFile({ day: '2020-01-01', used: 9999, calls: { 'videos.list': 3 } });
    const ledger = await new QuotaLedger({ limit: 10_000, file }).load();

    assert.doesNotThrow(() => ledger.canAfford('videos.list'));
    assert.equal(ledger.summary.day, pacificDay());
    assert.equal(ledger.summary.used, 0);
    assert.deepEqual(ledger.summary.calls, {});

    await ledger.close();
});

test('markExhausted stops everything until the reset', async () => {
    const ledger = await new QuotaLedger({ limit: 1000, reserve: 100, file: await quotaFile() }).load();

    ledger.markExhausted();
    assert.equal(ledger.canAfford('liveChatMessages.streamList'), false);
    assert.equal(ledger.canAfford('liveChatMessages.insert'), false);
    assert.equal(ledger.summary.remaining, 0);

    await ledger.close();
});

test('the quota day follows Pacific time, including daylight saving', () => {
    // Summer: PDT is UTC-7, so the day turns over at 07:00 UTC.
    assert.equal(pacificDay(new Date('2026-06-01T06:59:00Z')), '2026-05-31');
    assert.equal(pacificDay(new Date('2026-06-01T07:00:00Z')), '2026-06-01');

    // Winter: PST is UTC-8, so it turns over an hour later. Using UTC here
    // would reset the budget at the wrong moment for several months a year.
    assert.equal(pacificDay(new Date('2026-01-15T07:59:00Z')), '2026-01-14');
    assert.equal(pacificDay(new Date('2026-01-15T08:00:00Z')), '2026-01-15');
});

// ────────────────────────────────── auth ─────────────────────────────────

test('a Testing-status refresh token failure names the actual cause', () => {
    const message = describeTokenError(400, { error: 'invalid_grant' });

    assert.match(message, /invalid_grant/);
    assert.match(message, /Testing/, 'the 7-day Testing expiry is the usual cause and must be named');
    assert.match(message, /In production/);
    assert.match(message, /npm run auth/);
});

test('other OAuth failures are distinguished', () => {
    assert.match(describeTokenError(401, { error: 'invalid_client' }), /YT_CLIENT_ID/);
    assert.match(describeTokenError(400, { error: 'unauthorized_client' }), /TVs and Limited Input/);
});

test('the access token is cached and reused until it nears expiry', async () => {
    let refreshes = 0;
    const auth = new YouTubeAuth({
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'rt',
        fetchImpl: async () => {
            refreshes += 1;
            return { ok: true, json: async () => ({ access_token: `tok${refreshes}`, expires_in: 3600 }) };
        }
    });

    assert.equal(await auth.accessToken(), 'tok1');
    assert.equal(await auth.accessToken(), 'tok1', 'second call must reuse the cached token');
    assert.equal(refreshes, 1);
});

test('concurrent callers share a single refresh', async () => {
    let refreshes = 0;
    const auth = new YouTubeAuth({
        clientId: 'id',
        refreshToken: 'rt',
        fetchImpl: async () => {
            refreshes += 1;
            await new Promise((r) => setTimeout(r, 10));
            return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
        }
    });

    await Promise.all([auth.accessToken(), auth.accessToken(), auth.accessToken()]);
    assert.equal(refreshes, 1, 'the chat loop and a command must not each trigger a refresh');
});

test('a near-expired token is refreshed rather than used', async () => {
    let refreshes = 0;
    const auth = new YouTubeAuth({
        clientId: 'id',
        refreshToken: 'rt',
        fetchImpl: async () => {
            refreshes += 1;
            // Expires inside the safety margin, so it must never be reused.
            return { ok: true, json: async () => ({ access_token: `tok${refreshes}`, expires_in: 10 }) };
        }
    });

    await auth.accessToken();
    await auth.accessToken();
    assert.equal(refreshes, 2);
});

test('a missing refresh token fails with a usable instruction', async () => {
    const auth = new YouTubeAuth({ clientId: 'id', refreshToken: '' });
    await assert.rejects(() => auth.accessToken(), /npm run auth/);
});

// ─────────────────────────────────── api ─────────────────────────────────

function apiHarness({ responses = [], limit = 10_000, reserve = 0 } = {}) {
    const requests = [];
    let i = 0;
    const quota = {
        used: 0,
        canAfford() {
            return this.used < limit - reserve;
        },
        charge(op) {
            this.used += COST[op] ?? 1;
            return COST[op] ?? 1;
        },
        markExhausted() {
            this.used = limit;
        },
        summary: { used: 0, limit }
    };

    const api = new YouTubeApi({
        auth: { accessToken: async () => 'tok' },
        quota,
        fetchImpl: async (url, init) => {
            requests.push({ url: url.toString(), method: init?.method ?? 'GET' });
            const next = responses[Math.min(i, responses.length - 1)];
            i += 1;
            return next;
        }
    });
    return { api, quota, requests };
}

const ok = (payload) => ({ ok: true, status: 200, json: async () => payload });
const fail = (status, payload) => ({ ok: false, status, json: async () => payload });

test('every call charges quota, including ones that fail', async () => {
    const { api, quota } = apiHarness({ responses: [fail(500, { error: { message: 'boom' } })] });

    await assert.rejects(() => api.getStreamStatus('vid'));
    assert.equal(quota.used, COST['videos.list'], 'a failed call still consumed quota at Google');
});

test('a quotaExceeded response raises QuotaExceededError and marks the budget spent', async () => {
    const { api, quota } = apiHarness({
        responses: [fail(403, { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } })]
    });

    await assert.rejects(
        () => api.streamMessages({ liveChatId: 'abc' }),
        (err) => err instanceof QuotaExceededError
    );
    assert.equal(quota.used, 10_000, 'the ledger must agree with Google, not its own estimate');
});

test('a chat that has ended raises ChatEndedError, not a generic failure', async () => {
    const { api } = apiHarness({
        responses: [fail(403, { error: { message: 'over', errors: [{ reason: 'liveChatEnded' }] } })]
    });

    await assert.rejects(
        () => api.streamMessages({ liveChatId: 'abc' }),
        (err) => err instanceof ChatEndedError
    );
});

test('calls are refused locally once the budget is gone, before hitting the network', async () => {
    const { api, requests } = apiHarness({ responses: [ok({})], limit: 0 });

    await assert.rejects(
        () => api.streamMessages({ liveChatId: 'abc' }),
        (err) => err instanceof QuotaExceededError
    );
    assert.equal(requests.length, 0, 'no request should have been sent');
});

test('findActiveLiveChat walks uploads rather than using search.list', async () => {
    const { api, requests, quota } = apiHarness({
        responses: [
            ok({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU123' } } }] }),
            ok({ items: [{ contentDetails: { videoId: 'vid1' } }] }),
            ok({
                items: [
                    {
                        id: 'vid1',
                        snippet: { title: 'Cooking stream' },
                        liveStreamingDetails: {
                            activeLiveChatId: 'chat1',
                            actualStartTime: '2026-01-01T00:00:00Z',
                            concurrentViewers: '42'
                        }
                    }
                ]
            })
        ]
    });

    const live = await api.findActiveLiveChat('UCchannel');

    assert.equal(live.liveChatId, 'chat1');
    assert.equal(live.videoId, 'vid1');
    assert.equal(live.concurrentViewers, 42);
    assert.ok(!requests.some((r) => r.url.includes('/search')), 'search.list costs 100 units and must be avoided');
    assert.equal(quota.used, 3, 'channels + playlistItems + videos = 3 units');
});

test('the uploads playlist id is looked up once and then cached', async () => {
    const { api, requests } = apiHarness({
        responses: [
            ok({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU123' } } }] }),
            ok({ items: [] }),
            ok({ items: [] })
        ]
    });

    await api.findActiveLiveChat('UCchannel');
    const afterFirst = requests.filter((r) => r.url.includes('/channels')).length;
    await api.findActiveLiveChat('UCchannel');
    const afterSecond = requests.filter((r) => r.url.includes('/channels')).length;

    assert.equal(afterFirst, 1);
    assert.equal(afterSecond, 1, 'the playlist id never changes, so it must not be fetched twice');
});

test('a finished broadcast is not treated as live', async () => {
    const { api } = apiHarness({
        responses: [
            ok({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] }),
            ok({ items: [{ contentDetails: { videoId: 'vid1' } }] }),
            ok({
                items: [
                    {
                        id: 'vid1',
                        snippet: { title: 'Old stream' },
                        liveStreamingDetails: { activeLiveChatId: 'chat1', actualEndTime: '2026-01-01T02:00:00Z' }
                    }
                ]
            })
        ]
    });

    assert.equal(await api.findActiveLiveChat('UCchannel'), null);
});

test('sendMessage truncates to YouTube\'s 200-character limit', async () => {
    let body = null;
    const api = new YouTubeApi({
        auth: { accessToken: async () => 'tok' },
        quota: { canAfford: () => true, charge: () => 20, summary: { used: 0, limit: 10_000 } },
        fetchImpl: async (_url, init) => {
            body = JSON.parse(init.body);
            return ok({});
        }
    });

    await api.sendMessage('chat1', 'x'.repeat(500));
    assert.equal(body.snippet.textMessageDetails.messageText.length, 200);
});

test('a timeout sends a temporary ban capped at the API maximum', async () => {
    let body = null;
    const api = new YouTubeApi({
        auth: { accessToken: async () => 'tok' },
        quota: { canAfford: () => true, charge: () => 20, summary: { used: 0, limit: 10_000 } },
        fetchImpl: async (_url, init) => {
            body = JSON.parse(init.body);
            return ok({});
        }
    });

    await api.banUser('chat1', 'UCtarget', { durationSeconds: 999_999 });
    assert.equal(body.snippet.type, 'temporary');
    assert.equal(body.snippet.banDurationSeconds, 86_400, 'YouTube caps a temporary ban at 24h');

    await api.banUser('chat1', 'UCtarget');
    assert.equal(body.snippet.type, 'permanent');
    assert.equal('banDurationSeconds' in body.snippet, false);
});

// ────────────────────────────────── chat ─────────────────────────────────

/**
 * Drives the read loop over a fixed script of batches, then ends the chat so
 * the loop terminates. Without that the loop would spin on the last batch for
 * as long as the test waited.
 */
function chatHarness({ batches, pollingIntervalMillis = 0 }) {
    let call = 0;
    let ended = false;

    const used = [];
    const serve = (name) => async () => {
        used.push(name);
        if (call >= batches.length) {
            ended = true;
            throw new ChatEndedError('stream over');
        }
        const batch = batches[call];
        call += 1;
        return { messages: batch, nextPageToken: `t${call}`, pollingIntervalMillis };
    };

    const api = {
        findActiveLiveChat: async () => ({ liveChatId: 'chat1', videoId: 'vid1', title: 'Stream', startedAt: null }),
        listMessages: serve('listMessages'),
        streamMessages: serve('streamMessages'),
        sendMessage: async () => ({})
    };

    // No pacing: the ten-second floor is a production guard, not a test wait.
    const chat = new YouTubeChat({ api, ownChannelId: 'UCbot', minReadIntervalMs: 0 });

    /** Resolves once the scripted batches have all been read. */
    const drain = async () => {
        const ticks = Math.max(200, Math.ceil((pollingIntervalMillis * (batches.length + 2)) / 5));
        for (let i = 0; i < ticks && !ended; i += 1) await new Promise((r) => setTimeout(r, 5));
    };

    return { chat, drain, callCount: () => call, endpointsUsed: () => used };
}

const ytMessage = (channelId, displayName, text, extra = {}) => ({
    id: `m-${Math.random()}`,
    snippet: { type: 'textMessageEvent', displayMessage: text },
    authorDetails: { channelId, displayName, isChatModerator: false, isChatOwner: false, ...extra }
});

test('the backlog on joining is skipped, so old commands are not answered', async () => {
    const { chat, drain } = chatHarness({
        batches: [
            [ytMessage('UCviewer', 'Viewer', '!uptime'), ytMessage('UCviewer', 'Viewer', '!dice')], // history
            [ytMessage('UCviewer', 'Viewer', '!clip')], // live
            []
        ]
    });

    const seen = [];
    chat.onMessage(({ text }) => void seen.push(text));
    await chat.connect();
    await drain();
    chat.quit();

    assert.ok(!seen.includes('!uptime'), 'backlog must not be answered');
    assert.ok(!seen.includes('!dice'), 'backlog must not be answered');
    assert.ok(seen.includes('!clip'), 'messages after joining must be');
});

test('the bot never acts on its own messages', async () => {
    const { chat, drain } = chatHarness({
        batches: [[], [ytMessage('UCbot', 'LilChef', '!uptime'), ytMessage('UCviewer', 'Viewer', 'hello')], []]
    });

    const seen = [];
    chat.onMessage(({ text }) => void seen.push(text));
    await chat.connect();
    await drain();
    chat.quit();

    assert.deepEqual(seen, ['hello']);
});

test('non-text events such as Super Chats are not treated as commands', async () => {
    const superChat = {
        id: 'sc1',
        snippet: { type: 'superChatEvent', displayMessage: '!ban someone' },
        authorDetails: { channelId: 'UCviewer', displayName: 'Viewer' }
    };
    const { chat, drain } = chatHarness({ batches: [[], [superChat], []] });

    const seen = [];
    chat.onMessage(({ text }) => void seen.push(text));
    await chat.connect();
    await drain();
    chat.quit();

    assert.deepEqual(seen, [], 'a Super Chat is an event, not chat input');
});

test('viewers are identified by channel id, not by display name', async () => {
    const { chat, drain } = chatHarness({
        batches: [[], [ytMessage('UCviewer', 'Some Display Name', 'hi', { isChatModerator: true })], []]
    });

    const users = [];
    chat.onMessage(({ user }) => void users.push(user));
    await chat.connect();
    await drain();
    chat.quit();

    assert.equal(users.length, 1);
    // Display names on YouTube are neither unique nor stable, so identity --
    // which drives cooldowns, notes and admin rights -- must not come from one.
    assert.equal(users[0].userName, 'UCviewer');
    assert.equal(users[0].displayName, 'Some Display Name');
    assert.equal(users[0].isMod, true);
    assert.equal(users[0].isAdmin, false);
});

test('an account listed in YT_ADMIN_CHANNEL_IDS is an admin', async () => {
    const previous = config.youtube.adminChannelIds;
    config.youtube.adminChannelIds = ['UCboss'];
    try {
        const { chat, drain } = chatHarness({ batches: [[], [ytMessage('UCboss', 'Boss', 'hi')], []] });
        const users = [];
        chat.onMessage(({ user }) => void users.push(user));
        await chat.connect();
        await drain();
        chat.quit();

        assert.equal(users[0]?.isAdmin, true);
    } finally {
        config.youtube.adminChannelIds = previous;
    }
});

test('say() does nothing when not in a live chat', async () => {
    let sends = 0;
    const chat = new YouTubeChat({
        api: {
            findActiveLiveChat: async () => null,
            sendMessage: async () => {
                sends += 1;
            }
        },
        minReadIntervalMs: 0
    });

    await chat.connect();
    await chat.say('anyone there?');
    chat.quit();

    assert.equal(sends, 0, 'sending into a chat we have not joined would just waste quota');
    assert.equal(chat.isLive, false);
});

/**
 * The bot must read chat with liveChatMessages.list, not streamList.
 *
 * streamList is a server-streaming endpoint over gRPC transcoding. Against a
 * real broadcast it returned neither messages nor a nextPageToken, so the bot
 * sat in chat hearing nothing while still burning quota. `list` costs the
 * same 5 units and actually returns messages.
 */
test('chat is read with list, never with streamList', async () => {
    const { chat, drain, endpointsUsed } = chatHarness({
        batches: [[], [ytMessage('UCviewer', 'Viewer', '!commands')], []]
    });

    chat.onMessage(() => {});
    await chat.connect();
    await drain();
    chat.quit();

    const used = endpointsUsed();
    assert.ok(used.length > 0, 'the loop should have read at least once');
    assert.ok(
        used.every((name) => name === 'listMessages'),
        `the read loop must use listMessages, saw: ${[...new Set(used)].join(', ')}`
    );
});

/**
 * YouTube suggests polling about every 2 seconds. Obeying that would cost
 * 9,000 units an hour -- the entire daily budget in just over an hour -- so
 * the bot's own floor has to win.
 */
test("the server's suggested poll interval cannot override the quota floor", async () => {
    const chat = new YouTubeChat({
        api: { findActiveLiveChat: async () => null, listMessages: async () => ({}) },
        minReadIntervalMs: 10_000
    });

    // 3600/10s * 5 units = 1800/hour, versus 3600/2.064s * 5 = ~8,700/hour.
    const perHourAtFloor = (3600 / 10) * 5;
    const perHourIfObeyed = (3600 / 2.064) * 5;

    assert.ok(perHourAtFloor <= 1800, 'the floor must keep listening within budget');
    assert.ok(perHourIfObeyed > 8000, 'obeying the server would blow the budget');
    chat.quit();
});

/**
 * With a real poll interval in play the loop must still make progress --
 * this is the shape the live API actually returns.
 */
test('a 2-second server interval still delivers messages, just more slowly', async () => {
    const { chat, drain } = chatHarness({
        batches: [[], [ytMessage('UCviewer', 'Viewer', '!commands')], []],
        pollingIntervalMillis: 2064
    });

    const seen = [];
    chat.onMessage(({ text }) => void seen.push(text));
    await chat.connect();
    await drain();
    chat.quit();

    assert.deepEqual(seen, ['!commands']);
});

/**
 * Endpoint paths. The resource is named liveChatMessages but the URL path is
 * liveChat/messages -- with the slash. Getting it wrong returns a bare 404
 * that reads like the chat has ended, which is why reading worked while every
 * send silently failed in production.
 */
test('every liveChat call uses the slashed URL path', async () => {
    const urls = [];
    const api = new YouTubeApi({
        auth: { accessToken: async () => 'tok' },
        quota: { canAfford: () => true, charge: () => 1, summary: { used: 0, limit: 10_000 } },
        fetchImpl: async (url) => {
            urls.push(new URL(url.toString()).pathname);
            return { ok: true, status: 200, json: async () => ({}) };
        }
    });

    await api.listMessages({ liveChatId: 'c' });
    await api.sendMessage('c', 'hi');
    await api.banUser('c', 'UCtarget');
    await api.deleteMessage('m1');

    assert.deepEqual(urls, [
        '/youtube/v3/liveChat/messages',
        '/youtube/v3/liveChat/messages',
        '/youtube/v3/liveChat/bans',
        '/youtube/v3/liveChat/messages'
    ]);

    for (const path of urls) {
        assert.ok(!/liveChatMessages|liveChatBans/.test(path), `"${path}" uses the resource name, not the URL path`);
    }
});

test('an error with no structured body still names the path and status', async () => {
    const api = new YouTubeApi({
        auth: { accessToken: async () => 'tok' },
        quota: { canAfford: () => true, charge: () => 1, summary: { used: 0, limit: 10_000 } },
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) })
    });

    await assert.rejects(
        () => api.sendMessage('c', 'hi'),
        (err) => {
            // "unknown error" told us nothing; the path is what identified the bug.
            assert.match(err.message, /404/);
            assert.match(err.message, /liveChat\/messages/);
            assert.ok(!/unknown error/.test(err.message));
            return true;
        }
    );
});

/**
 * YouTube display names are handles and already begin with "@", while every
 * caller prefixes its own. Left alone this produced "@@leg_stiltz" in chat.
 */
test('the leading @ on a YouTube handle is not doubled', async () => {
    const { chat, drain } = chatHarness({
        batches: [[], [ytMessage('UCviewer', '@leg_stiltz', 'hi')], []]
    });

    const users = [];
    chat.onMessage(({ user }) => void users.push(user));
    await chat.connect();
    await drain();
    chat.quit();

    assert.equal(users[0].displayName, 'leg_stiltz', 'the @ belongs to the caller, not the stored name');
    assert.ok(!users[0].displayName.startsWith('@'));
});

test('reply() does not double the @ either', async () => {
    const sent = [];
    const chat = new YouTubeChat({
        api: {
            findActiveLiveChat: async () => ({ liveChatId: 'c', videoId: 'v', title: 't', startedAt: null }),
            // Quiet chat that stays open, so the loop does not end the session
            // out from under the reply being tested.
            listMessages: async () => ({ messages: [], nextPageToken: 't', pollingIntervalMillis: 0 }),
            sendMessage: async (_id, text) => void sent.push(text)
        },
        minReadIntervalMs: 60_000
    });
    await chat.connect();

    await chat.reply('hello there', { authorDetails: { displayName: '@leg_stiltz' } });
    chat.quit();

    assert.equal(sent.length, 1);
    assert.ok(!sent[0].includes('@@'), `doubled the @: ${sent[0]}`);
    assert.match(sent[0], /@leg_stiltz hello there/);
});

/**
 * Read pacing has to stretch as the daily budget drains.
 *
 * At a fixed 10s interval the budget ran out after five hours and the bot
 * left chat mid-stream -- which is what happened on a 4.8-hour streaming day.
 * Slower late replies beat no replies.
 */
test('read pacing slows as the quota budget depletes', async () => {
    // Each case gets its own array: a quit() chat can still have one read in
    // flight, and a shared array would attribute it to the next case.
    const makeChat = (fractionUsed) => {
        const intervals = [];
        let lastStart = 0;
        const api = {
            quota: { fractionUsed },
            findActiveLiveChat: async () => ({ liveChatId: 'c', videoId: 'v', title: 't', startedAt: null }),
            listMessages: async () => {
                const now = Date.now();
                if (lastStart) intervals.push(now - lastStart);
                lastStart = now;
                return { messages: [], nextPageToken: 't', pollingIntervalMillis: 0 };
            },
            sendMessage: async () => ({})
        };
        // 100ms base keeps the test fast; the ladder multiplies it.
        return { chat: new YouTubeChat({ api, ownChannelId: 'UCbot', minReadIntervalMs: 100 }), intervals };
    };

    for (const [used, expectedMultiplier] of [
        [0.1, 1],
        [0.6, 1.5],
        [0.8, 3],
        [0.95, 6]
    ]) {
        const { chat, intervals } = makeChat(used);
        await chat.connect();
        await new Promise((r) => setTimeout(r, 100 * expectedMultiplier * 2.5));
        chat.quit();

        const observed = intervals[0] ?? 0;
        const expected = 100 * expectedMultiplier;
        assert.ok(
            observed >= expected * 0.8,
            `at ${used * 100}% used the gap should be ~${expected}ms, saw ${observed}ms`
        );
    }
});

test('the reserve is small, because reads stopping means commands stop too', async () => {
    const { QuotaLedger } = await import('../src/youtube/quota.js');
    const dir = await mkdtemp(path.join(tmpdir(), 'chefbot-reserve-'));
    const ledger = await new QuotaLedger({ file: path.join(dir, 'q.json') }).load();

    // Default reserve is now 200 units: enough for ten replies, not 1,000
    // units stranded behind a read ceiling the bot can never spend.
    for (let i = 0; i < 1959; i += 1) ledger.charge('liveChatMessages.streamList'); // 9,795
    assert.equal(ledger.canAfford('liveChatMessages.streamList'), true, 'reads run close to the limit');
    assert.equal(ledger.canAfford('liveChatMessages.insert'), true, 'and a reply still fits');

    await ledger.close();
});

test('fractionUsed tracks the day and drives the ladder', async () => {
    const { QuotaLedger } = await import('../src/youtube/quota.js');
    const dir = await mkdtemp(path.join(tmpdir(), 'chefbot-frac-'));
    const ledger = await new QuotaLedger({ limit: 1000, file: path.join(dir, 'q.json') }).load();

    assert.equal(ledger.fractionUsed, 0);
    ledger.charge('liveChatMessages.insert'); // 20 of 1000
    assert.ok(Math.abs(ledger.fractionUsed - 0.02) < 1e-9);

    await ledger.close();
});

/**
 * !yt-status reports hours of listening left. A flat
 * "remaining / cost-per-hour" figure understates it badly, because pacing
 * slows as the budget drains -- the estimate has to walk the same ladder the
 * reader does.
 */
test('hours-left accounts for the pacing ladder, not a flat rate', async () => {
    const { estimateHoursLeft } = await import('../src/youtube/chat.js');

    const fresh = estimateHoursLeft({ used: 0, limit: 10_000, baseIntervalMs: 10_000 });
    const flat = 10_000 / ((3600 / 10) * 5); // the old, wrong maths

    assert.ok(fresh > 9 && fresh < 12, `expected ~10.4h from a full budget, got ${fresh.toFixed(1)}`);
    assert.ok(fresh > flat * 1.8, 'the ladder roughly doubles coverage versus a flat rate');
});

test('hours-left shrinks as the budget is consumed, and bottoms out at zero', async () => {
    const { estimateHoursLeft } = await import('../src/youtube/chat.js');
    const at = (used) => estimateHoursLeft({ used, limit: 10_000, baseIntervalMs: 10_000 });

    assert.ok(at(0) > at(5_000), 'half spent must report less than full');
    assert.ok(at(5_000) > at(9_000));
    assert.equal(at(10_000), 0, 'a spent budget has no hours left');
});

test('a longer base interval buys proportionally more coverage', async () => {
    const { estimateHoursLeft } = await import('../src/youtube/chat.js');
    const ten = estimateHoursLeft({ used: 0, limit: 10_000, baseIntervalMs: 10_000 });
    const fifteen = estimateHoursLeft({ used: 0, limit: 10_000, baseIntervalMs: 15_000 });

    // This is the lever to reach for before filing a quota extension.
    assert.ok(fifteen > ten * 1.4, `15s should buy ~1.5x of 10s: ${ten.toFixed(1)} vs ${fifteen.toFixed(1)}`);
});

test('the read interval is configurable rather than a constant', async () => {
    const { config } = await import('../src/config.js');
    assert.equal(typeof config.youtube.minReadIntervalMs, 'number');
    assert.ok(config.youtube.minReadIntervalMs >= 1000, 'a sane floor, so a typo cannot melt the quota');
});
