import { JsonStore } from '../store.js';
import { paths } from '../config.js';
import { logger } from '../logger.js';

/**
 * Unit costs, from developers.google.com/youtube/v3/determine_quota_cost.
 *
 * Unlike Twitch IRC, every YouTube read costs quota. A project gets 10,000
 * units a day, so listening is the dominant expense and the budget is what
 * decides whether the bot can stay in chat for a whole stream.
 */
export const COST = {
    'liveChatMessages.list': 5,
    'liveChatMessages.streamList': 5,
    'liveChatMessages.insert': 20,
    'liveChatBans.insert': 20,
    'liveChatBans.delete': 20,
    'liveChatMessages.delete': 20,
    'videos.list': 1,
    'liveBroadcasts.list': 1,
    'search.list': 100,
    'playlistItems.list': 1,
    'channels.list': 1
};

export const DEFAULT_DAILY_UNITS = 10_000;

/**
 * The YouTube quota day resets at midnight Pacific, not UTC.
 *
 * Computed from the US/Pacific wall clock so it follows daylight saving
 * without a timezone library.
 */
export function pacificDay(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(now);
}

/**
 * Tracks YouTube quota spend against the daily allowance.
 *
 * This is an *estimate*, deliberately. Google counts per project, so anything
 * else using the same credentials is invisible here, and on a host with no
 * persistent volume the counter resets whenever the container does. The
 * authoritative signal is a 403 quotaExceeded from the API, which the caller
 * handles separately -- this exists to reserve headroom and to make
 * "why did the bot go quiet" answerable from !yt-status.
 */
export class QuotaLedger {
    #store;
    #limit;
    #reserve;

    /**
     * @param {object} opts
     * @param {number} opts.limit    Daily unit allowance.
     * @param {number} opts.reserve  Units held back for sending replies.
     *   Small on purpose: reads stopping means the bot cannot receive a
     *   command either, so a large reserve just strands units. It exists only
     *   so an in-flight reply can still go out.
     */
    constructor({ limit = DEFAULT_DAILY_UNITS, reserve = 200, file = paths.ytQuota } = {}) {
        this.#limit = limit;
        this.#reserve = reserve;
        this.#store = new JsonStore(file, { day: pacificDay(), used: 0, calls: {} });
    }

    async load() {
        await this.#store.load();
        this.#rollDay();
        return this;
    }

    #rollDay() {
        const day = pacificDay();
        const data = this.#store.data;
        if (data.day === day) return;

        logger.info(`YouTube quota reset for ${day} (yesterday used ${data.used ?? 0} units)`);
        // Mutate in place; see the same note in ai/budget.js.
        data.day = day;
        data.used = 0;
        data.calls = {};
        this.#store.touch();
    }

    /**
     * Whether `operation` can run now.
     *
     * Reads must leave the reserve intact so replies keep working; writes may
     * spend into it, since a reply the viewer is waiting on matters more than
     * continuing to listen.
     */
    canAfford(operation) {
        this.#rollDay();
        const cost = COST[operation] ?? 1;
        const isWrite = operation.endsWith('.insert') || operation.endsWith('.delete');
        const ceiling = isWrite ? this.#limit : this.#limit - this.#reserve;
        return this.#store.data.used + cost <= ceiling;
    }

    /** Record a call. Returns the units charged. */
    charge(operation) {
        this.#rollDay();
        const cost = COST[operation] ?? 1;
        const data = this.#store.data;
        data.used += cost;
        data.calls[operation] = (data.calls[operation] ?? 0) + 1;
        this.#store.touch();
        return cost;
    }

    /** Mark the budget spent, after the API itself reports quotaExceeded. */
    markExhausted() {
        this.#rollDay();
        this.#store.data.used = this.#limit;
        this.#store.touch();
        logger.warn(
            `YouTube quota exhausted for ${this.#store.data.day}. The bot leaves YouTube chat ` +
                'until it resets at midnight Pacific.'
        );
    }

    /** How much of the day's budget is gone, 0..1. Drives read pacing. */
    get fractionUsed() {
        this.#rollDay();
        return this.#limit > 0 ? this.#store.data.used / this.#limit : 1;
    }

    get summary() {
        this.#rollDay();
        const { day, used, calls } = this.#store.data;
        return {
            day,
            used,
            limit: this.#limit,
            remaining: Math.max(0, this.#limit - used),
            percentUsed: Math.round((used / this.#limit) * 100),
            calls
        };
    }

    /** Rough hours of listening left, for operator-facing output. */
    hoursOfListeningLeft(unitsPerHour) {
        if (unitsPerHour <= 0) return Infinity;
        return this.summary.remaining / unitsPerHour;
    }

    async close() {
        await this.#store.close();
    }
}
