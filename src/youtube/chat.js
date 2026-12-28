import { logger } from '../logger.js';
import { config } from '../config.js';
import { chunkMessage } from '../ai/sanitize.js';
import { QuotaExceededError, ChatEndedError } from './api.js';

/** YouTube's own cap on a live chat message. */
const YT_MAX_MESSAGE = 200;

/**
 * Minimum spacing between chat reads, measured from the START of each call.
 *
 * Google holds a streaming read open for about ten seconds, so in normal
 * operation this never binds. It exists for the failure mode: if the server
 * starts closing streams immediately, a gap measured from when the call
 * *returned* would allow up to 3,600 reads an hour -- 18,000 units, the whole
 * day's budget gone in under half an hour. Pacing from the start caps the
 * worst case at roughly 1,800 units an hour, the same as normal operation.
 */
const MIN_READ_INTERVAL_MS = 10_000;

/**
 * Read pacing slows as the day's budget depletes.
 *
 * A fixed 10s pace costs 1,800 units an hour and runs out after five hours,
 * at which point the bot went silent mid-stream -- which is exactly what
 * happened on a 4.8-hour streaming day. Stretching the interval as the budget
 * drains trades latency for staying present: slower late replies beat no
 * replies. The ladder below covers roughly ten hours instead of five.
 */
export const PACE_LADDER = [
    { budgetUsedUnder: 0.5, multiplier: 1 }, //  10s
    { budgetUsedUnder: 0.75, multiplier: 1.5 }, //  15s
    { budgetUsedUnder: 0.9, multiplier: 3 }, //  30s
    { budgetUsedUnder: Infinity, multiplier: 6 } //  60s
];

/** Back off the live check once the budget is gone; it cannot join anyway. */
const EXHAUSTED_LIVE_CHECK_MS = 30 * 60 * 1000;

/** Backoff after an unexpected error, doubling to a ceiling. */
const ERROR_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 120_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/**
 * YouTube Live chat, shaped to match the Twitch ChatBridge.
 *
 * Two loops. One checks every few minutes whether the channel has gone live;
 * the other reads chat while it is. They are separate because listening costs
 * quota and a stream that is not running should cost almost nothing -- the
 * live check is two units, where listening is five units roughly every ten
 * seconds.
 *
 * The bot leaves chat when the stream ends, when the quota runs out, or when
 * Google reports the chat closed, and resumes on the next live stream.
 */
/**
 * Hours of listening the remaining budget buys, walking the same ladder the
 * reader uses. A flat "remaining / cost-per-hour" figure understates it badly,
 * because pacing slows as the budget drains.
 */
export function estimateHoursLeft({ used, limit, baseIntervalMs, unitsPerRead = 5 }) {
    let covered = 0;
    let from = used;

    for (const step of PACE_LADDER) {
        const ceiling = Math.min(limit, limit * step.budgetUsedUnder);
        const budget = ceiling - from;
        if (budget <= 0) continue;

        const readsPerHour = 3600 / ((baseIntervalMs * step.multiplier) / 1000);
        covered += budget / (readsPerHour * unitsPerRead);
        from = ceiling;
    }
    return covered;
}

export class YouTubeChat {
    #api;
    #messageHandlers = [];
    #liveChatId = null;
    #videoId = null;
    #pageToken = undefined;
    #running = false;
    #connected = false;
    #liveTimer = null;
    #readLoop = null;
    #backoff = ERROR_BACKOFF_MS;
    #ownChannelId = null;
    #seenFirstBatch = false;
    #sent = 0;
    #offlineSince = null;
    #quotaNoticeLogged = false;
    #liveCheckMs = config.youtube.livePollMs;
    #lastReadStartedAt = 0;
    #minReadIntervalMs;
    #serverIntervalMs = 0;

    constructor({ api, ownChannelId = null, minReadIntervalMs = config.youtube.minReadIntervalMs }) {
        this.#api = api;
        this.#ownChannelId = ownChannelId;
        this.#minReadIntervalMs = minReadIntervalMs;
    }

    /**
     * Wait until the next read may start.
     *
     * Paced from the START of the previous call, and never faster than
     * minReadIntervalMs however short an interval the server suggests.
     * YouTube asks for roughly 2s, which would be 9,000 units an hour --
     * the whole daily budget in just over an hour. Ten seconds costs 1,800
     * an hour and still collects every message, because each call returns
     * everything since the last page token.
     */
    /** The read interval in force right now, for operator-facing output. */
    get readIntervalMs() {
        return this.#pacedInterval();
    }

    /** The read interval for the budget remaining right now. */
    #pacedInterval() {
        const used = this.#api.quota?.fractionUsed ?? 0;
        const step = PACE_LADDER.find((s) => used < s.budgetUsedUnder) ?? PACE_LADDER.at(-1);
        return this.#minReadIntervalMs * step.multiplier;
    }

    async #pace() {
        const gap = Math.max(this.#pacedInterval(), this.#serverIntervalMs);
        const wait = this.#lastReadStartedAt + gap - Date.now();
        if (wait > 0) await sleep(wait);
        this.#lastReadStartedAt = Date.now();
    }

    get platform() {
        return 'youtube';
    }

    get isConnected() {
        return this.#connected;
    }

    get isLive() {
        return Boolean(this.#liveChatId);
    }

    get videoId() {
        return this.#videoId;
    }

    get messagesSent() {
        return this.#sent;
    }

    /** Always false here: YouTube gives each message an id, so we never confuse our own. */
    get sawDuplicateInstance() {
        return false;
    }

    get channel() {
        return config.youtube.channelId;
    }

    onMessage(handler) {
        this.#messageHandlers.push(handler);
    }

    /** Begin watching for the channel to go live. Returns immediately. */
    async connect() {
        this.#running = true;
        await this.#checkLive();
        this.#restartLiveTimer();
        logger.info(
            `YouTube watching channel ${config.youtube.channelId} ` +
                `(live check every ${Math.round(config.youtube.livePollMs / 60_000)}m)`
        );
    }

    /** (Re)arm the live-check timer at the current interval. */
    #restartLiveTimer() {
        if (this.#liveTimer) clearInterval(this.#liveTimer);
        this.#liveTimer = setInterval(() => void this.#checkLive(), this.#liveCheckMs);
        this.#liveTimer.unref?.();
    }

    /** Budget gone: stop checking every few minutes, it cannot join anyway. */
    #slowLiveChecks() {
        if (this.#liveCheckMs === EXHAUSTED_LIVE_CHECK_MS) return;
        this.#liveCheckMs = EXHAUSTED_LIVE_CHECK_MS;
        this.#restartLiveTimer();
    }

    /** Budget back after the Pacific reset: resume the normal cadence. */
    #normalLiveChecks() {
        if (this.#liveCheckMs === config.youtube.livePollMs) return;
        this.#liveCheckMs = config.youtube.livePollMs;
        this.#quotaNoticeLogged = false;
        this.#restartLiveTimer();
        logger.info('YouTube budget available again — resuming normal live checks');
    }

    async #checkLive() {
        if (!this.#running || this.#liveChatId) return;

        try {
            const live = await this.#api.findActiveLiveChat();
            // Getting this far means the budget is spendable again.
            this.#normalLiveChecks();
            if (!live) {
                if (!this.#offlineSince) this.#offlineSince = Date.now();
                return;
            }

            this.#liveChatId = live.liveChatId;
            this.#videoId = live.videoId;
            this.#pageToken = undefined;
            this.#seenFirstBatch = false;
            this.#offlineSince = null;
            this.#connected = true;

            logger.info(`YouTube is LIVE: "${live.title}" (${live.videoId}) — joining chat`);
            this.#readLoop = this.#readMessages();
        } catch (err) {
            if (err instanceof QuotaExceededError) {
                // Once a day, not every five minutes: the log was unreadable.
                if (!this.#quotaNoticeLogged) {
                    this.#quotaNoticeLogged = true;
                    logger.warn(
                        `YouTube budget spent for today — pausing live checks until the Pacific reset. ${err.message}`
                    );
                }
                this.#slowLiveChecks();
                return;
            }
            logger.warn(`YouTube live check failed: ${err.message}`);
        }
    }

    async #readMessages() {
        while (this.#running && this.#liveChatId) {
            try {
                await this.#pace();
                // liveChatMessages.list, not streamList. streamList is a
                // server-streaming endpoint over gRPC transcoding, and against
                // a real broadcast it returned neither messages nor a page
                // token, so the bot heard nothing at all. list costs the same
                // 5 units and works; the pacing above is what keeps the quota
                // equivalent to what streamList was budgeted at.
                const { messages, nextPageToken, pollingIntervalMillis } = await this.#api.listMessages({
                    liveChatId: this.#liveChatId,
                    pageToken: this.#pageToken
                });

                this.#pageToken = nextPageToken;
                this.#serverIntervalMs = pollingIntervalMillis ?? 0;
                this.#backoff = ERROR_BACKOFF_MS;

                // The first read without a page token returns up to ~75
                // messages of history. Answering those would mean replying to
                // commands from before the bot joined, so the backlog is
                // skipped and only the ids are remembered.
                if (!this.#seenFirstBatch) {
                    this.#seenFirstBatch = true;
                    if (messages.length > 0) {
                        logger.info(`YouTube skipped ${messages.length} message(s) of chat backlog`);
                    }
                } else {
                    for (const raw of messages) await this.#dispatch(raw);
                }

            } catch (err) {
                if (err instanceof ChatEndedError) {
                    logger.info('YouTube live chat ended — leaving chat and watching for the next stream');
                    this.#leaveChat();
                    return;
                }
                if (err instanceof QuotaExceededError) {
                    logger.warn(`YouTube quota exhausted — leaving chat until it resets. ${err.message}`);
                    this.#leaveChat();
                    return;
                }

                logger.warn(`YouTube chat read failed, retrying in ${this.#backoff / 1000}s: ${err.message}`);
                await sleep(this.#backoff);
                this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MS);
            }
        }
    }

    #leaveChat() {
        this.#liveChatId = null;
        this.#videoId = null;
        this.#pageToken = undefined;
        this.#connected = false;
        this.#readLoop = null;
    }

    async #dispatch(raw) {
        const author = raw.authorDetails ?? {};
        const text = raw.snippet?.displayMessage ?? raw.snippet?.textMessageDetails?.messageText ?? '';

        // Only ordinary text messages are commands. Super Chats and membership
        // events arrive here too and are handled as events, not input.
        if (raw.snippet?.type !== 'textMessageEvent' || !text) return;

        // Never act on our own output.
        if (this.#ownChannelId && author.channelId === this.#ownChannelId) return;

        const user = {
            id: author.channelId,
            // Channel id, not display name: YouTube display names are neither
            // unique nor stable, so using one as an identity would let anyone
            // inherit another viewer's cooldowns, notes or admin rights.
            userName: author.channelId,
            // YouTube handles already carry the "@", and every caller adds
            // its own, which produced "@@leg_stiltz" in chat.
            displayName: (author.displayName ?? 'someone').replace(/^@+/, ''),
            isMod: Boolean(author.isChatModerator),
            isBroadcaster: Boolean(author.isChatOwner),
            isAdmin: config.youtube.adminChannelIds.includes(author.channelId),
            isSubscriber: Boolean(author.isChatSponsor)
        };

        for (const handler of this.#messageHandlers) {
            try {
                await handler({ platform: 'youtube', channel: this.channel, username: user.userName, user, text, msg: raw });
            } catch (err) {
                logger.error('YouTube message handler threw:', err);
            }
        }
    }

    /** Send a message, split to YouTube's 200-character limit. */
    async say(text) {
        if (!this.#liveChatId) {
            logger.debug('YouTube say() ignored — not currently in a live chat');
            return;
        }

        for (const chunk of chunkMessage(text, { limit: YT_MAX_MESSAGE - 10, maxChunks: 2 })) {
            try {
                await this.#api.sendMessage(this.#liveChatId, chunk);
                this.#sent += 1;
            } catch (err) {
                if (err instanceof QuotaExceededError) {
                    logger.warn('YouTube message not sent: quota exhausted');
                    this.#leaveChat();
                    return;
                }
                logger.warn(`YouTube message failed to send: ${err.message}`);
                return;
            }
        }
    }

    /**
     * YouTube live chat has no threaded replies, so a reply is a message that
     * names the viewer. The caller already prefixes AI output with @name, so
     * this only adds one when it is missing.
     */
    async reply(text, msg) {
        const name = (msg?.authorDetails?.displayName ?? '').replace(/^@+/, '');
        const alreadyNamed = name && text.includes(`@${name}`);
        await this.say(alreadyNamed || !name ? text : `@${name} ${text}`);
    }

    get liveChatId() {
        return this.#liveChatId;
    }

    quit() {
        this.#running = false;
        if (this.#liveTimer) clearInterval(this.#liveTimer);
        this.#liveTimer = null;
        this.#leaveChat();
    }
}
