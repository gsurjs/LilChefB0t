import { logger } from '../logger.js';
import { config } from '../config.js';

const BASE = 'https://www.googleapis.com/youtube/v3';
const STREAM_BASE = 'https://youtube.googleapis.com/youtube/v3';

/** Raised when Google says the daily quota is gone; the caller stands down. */
export class QuotaExceededError extends Error {
    constructor(message) {
        super(message);
        this.name = 'QuotaExceededError';
    }
}

/** Raised when the live chat has ended, so the caller stops listening. */
export class ChatEndedError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ChatEndedError';
    }
}

const isQuotaError = (payload) =>
    (payload?.error?.errors ?? []).some((e) => e.reason === 'quotaExceeded' || e.reason === 'dailyLimitExceeded');

const isChatEnded = (payload) =>
    (payload?.error?.errors ?? []).some(
        (e) => e.reason === 'liveChatEnded' || e.reason === 'liveChatNotFound' || e.reason === 'forbidden'
    );

/**
 * The YouTube Data API calls the bot needs.
 *
 * Written against the REST endpoints with plain fetch rather than the official
 * client: `googleapis` unpacks to about 246 MB for a handful of calls, and the
 * whole project is otherwise six dependencies.
 *
 * Every call goes through #request, which charges the quota ledger first and
 * refuses when the budget is gone. That matters more here than on Twitch --
 * there is no free persistent connection, so listening itself is metered.
 */
export class YouTubeApi {
    #auth;
    #quota;
    #fetch;
    // A channel's uploads playlist id never changes, so looking it up once
    // saves a unit on every live check -- about 290 units a day.
    #uploadsPlaylistId = null;

    constructor({ auth, quota, fetchImpl = fetch }) {
        this.#auth = auth;
        this.#quota = quota;
        this.#fetch = fetchImpl;
    }

    get quota() {
        return this.#quota;
    }

    async #request(operation, { path, params = {}, method = 'GET', body, base = BASE }) {
        if (!this.#quota.canAfford(operation)) {
            throw new QuotaExceededError(
                `Local quota budget is spent (${this.#quota.summary.used}/${this.#quota.summary.limit} units). ` +
                    'Resets at midnight Pacific.'
            );
        }

        const url = new URL(`${base}/${path}`);
        for (const [key, value] of Object.entries(params)) {
            if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
        }

        const token = await this.#auth.accessToken();
        // Charge before the response: a call that fails still consumed quota,
        // and under-counting is what blows the daily budget.
        this.#quota.charge(operation);

        const response = await this.#fetch(url, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                ...(body ? { 'content-type': 'application/json' } : {})
            },
            ...(body ? { body: JSON.stringify(body) } : {})
        });

        if (response.status === 204) return null;

        const payload = await response.json().catch(() => ({}));

        if (!response.ok) {
            if (isQuotaError(payload)) {
                this.#quota.markExhausted();
                throw new QuotaExceededError(payload.error?.message ?? 'YouTube daily quota exceeded.');
            }
            if (isChatEnded(payload)) {
                throw new ChatEndedError(payload.error?.message ?? 'The live chat is no longer available.');
            }
            const detail =
                payload.error?.message ??
                payload.error?.errors?.[0]?.reason ??
                // A 404 from a wrong path returns no structured error at all,
                // so fall back to whatever came back rather than "unknown".
                (Object.keys(payload).length > 0 ? JSON.stringify(payload).slice(0, 200) : 'empty response body');
            throw new Error(
                `YouTube ${operation} failed (HTTP ${response.status}) at ${url.pathname}: ${detail}`
            );
        }

        return payload;
    }

    // ------------------------------------------------------------- discovery

    /**
     * Find the channel's active live chat, or null when it is not live.
     *
     * Deliberately avoids search.list, which costs 100 units against a
     * separate 100-call bucket. Walking the uploads playlist costs 2 units,
     * so a check every few minutes is affordable all day.
     */
    async findActiveLiveChat(channelId = config.youtube.channelId) {
        if (!this.#uploadsPlaylistId) {
            const channel = await this.#request('channels.list', {
                path: 'channels',
                params: { part: 'contentDetails', id: channelId }
            });

            this.#uploadsPlaylistId = channel?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads ?? null;
            if (!this.#uploadsPlaylistId) {
                logger.warn(`No uploads playlist for channel ${channelId} — is YT_CHANNEL_ID a UC... id?`);
                return null;
            }
        }
        const uploads = this.#uploadsPlaylistId;

        const recent = await this.#request('playlistItems.list', {
            path: 'playlistItems',
            params: { part: 'contentDetails', playlistId: uploads, maxResults: 5 }
        });

        const videoIds = (recent?.items ?? [])
            .map((item) => item.contentDetails?.videoId)
            .filter(Boolean);
        if (videoIds.length === 0) return null;

        // One videos.list covers all candidates for a single unit.
        const videos = await this.#request('videos.list', {
            path: 'videos',
            params: { part: 'liveStreamingDetails,snippet', id: videoIds.join(',') }
        });

        for (const video of videos?.items ?? []) {
            const chatId = video.liveStreamingDetails?.activeLiveChatId;
            // actualEndTime present means the stream has finished.
            if (chatId && !video.liveStreamingDetails?.actualEndTime) {
                return {
                    liveChatId: chatId,
                    videoId: video.id,
                    title: video.snippet?.title ?? '',
                    startedAt: video.liveStreamingDetails?.actualStartTime
                        ? new Date(video.liveStreamingDetails.actualStartTime)
                        : null,
                    concurrentViewers: Number(video.liveStreamingDetails?.concurrentViewers ?? 0) || null
                };
            }
        }
        return null;
    }

    /** Live metadata for an in-progress broadcast, for !uptime and the AI tools. */
    async getStreamStatus(videoId) {
        if (!videoId) return { live: false };

        const videos = await this.#request('videos.list', {
            path: 'videos',
            params: { part: 'liveStreamingDetails,snippet', id: videoId }
        });
        const video = videos?.items?.[0];
        if (!video?.liveStreamingDetails || video.liveStreamingDetails.actualEndTime) return { live: false };

        const startedAt = video.liveStreamingDetails.actualStartTime
            ? new Date(video.liveStreamingDetails.actualStartTime)
            : null;

        return {
            live: true,
            title: video.snippet?.title ?? '',
            game: null, // YouTube has no category equivalent on a live video.
            viewers: Number(video.liveStreamingDetails.concurrentViewers ?? 0) || 0,
            startedAt,
            uptimeMinutes: startedAt ? Math.floor((Date.now() - startedAt.getTime()) / 60_000) : null
        };
    }

    // ------------------------------------------------------------------ chat

    /**
     * One server-streaming read of the chat.
     *
     * Each stream is closed by the server after roughly ten seconds, so this
     * is called in a loop with the previous nextPageToken. That shape is
     * Google's, not ours: it is still cheaper and lower-latency than polling
     * liveChatMessages.list on an interval.
     */
    async streamMessages({ liveChatId, pageToken }) {
        const payload = await this.#request('liveChatMessages.streamList', {
            base: STREAM_BASE,
            path: 'liveChat/messages/stream',
            params: {
                liveChatId,
                part: 'snippet,authorDetails',
                pageToken,
                maxResults: 2000
            }
        });

        return {
            messages: payload?.items ?? [],
            nextPageToken: payload?.nextPageToken,
            pollingIntervalMillis: payload?.pollingIntervalMillis ?? 0
        };
    }

    /** Fallback when streaming is unavailable: a plain interval poll. */
    async listMessages({ liveChatId, pageToken }) {
        const payload = await this.#request('liveChatMessages.list', {
            path: 'liveChat/messages',
            params: { liveChatId, part: 'snippet,authorDetails', pageToken, maxResults: 2000 }
        });

        return {
            messages: payload?.items ?? [],
            nextPageToken: payload?.nextPageToken,
            pollingIntervalMillis: payload?.pollingIntervalMillis ?? 5000
        };
    }

    /** Post a message. YouTube caps live chat messages at 200 characters. */
    async sendMessage(liveChatId, text) {
        return this.#request('liveChatMessages.insert', {
            // liveChat/messages, with the slash. The resource is named
            // liveChatMessages but the path is not; getting this wrong is a
            // 404 that reads like the chat is gone.
            path: 'liveChat/messages',
            method: 'POST',
            params: { part: 'snippet' },
            body: {
                snippet: {
                    liveChatId,
                    type: 'textMessageEvent',
                    textMessageDetails: { messageText: text.slice(0, 200) }
                }
            }
        });
    }

    // ------------------------------------------------------------ moderation

    /**
     * Ban or time out a viewer.
     *
     * The authorizing account must own the channel or be a designated live
     * chat moderator. `banDurationSeconds` caps at 86400 per the API.
     */
    async banUser(liveChatId, channelId, { durationSeconds } = {}) {
        return this.#request('liveChatBans.insert', {
            path: 'liveChat/bans',
            method: 'POST',
            params: { part: 'snippet' },
            body: {
                snippet: {
                    liveChatId,
                    type: durationSeconds ? 'temporary' : 'permanent',
                    bannedUserDetails: { channelId },
                    ...(durationSeconds ? { banDurationSeconds: Math.min(durationSeconds, 86_400) } : {})
                }
            }
        });
    }

    /** Delete a single chat message. YouTube has no "clear all" equivalent. */
    async deleteMessage(messageId) {
        return this.#request('liveChatMessages.delete', {
            path: 'liveChat/messages',
            method: 'DELETE',
            params: { id: messageId }
        });
    }
}
