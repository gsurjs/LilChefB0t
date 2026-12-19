import { capabilities, CAP } from '../platform.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { YouTubeAuth } from './auth.js';
import { YouTubeApi } from './api.js';
import { YouTubeChat } from './chat.js';
import { QuotaLedger } from './quota.js';

/**
 * Assemble the YouTube side and declare what it can actually do.
 *
 * Capabilities are narrower than Twitch's, and deliberately honest about it:
 *
 *  - moderation: yes, via liveChatBans, provided the authorized account is
 *    the channel owner or a designated live chat moderator.
 *  - clearChat: no. YouTube deletes messages one at a time; there is no
 *    bulk clear in the API.
 *  - followage / clips / shoutout: no. YouTube exposes no per-viewer
 *    subscription date, and clips are not in the Data API.
 *  - streamInfo: yes, but with no game or category -- a live broadcast has
 *    no equivalent field.
 */
export async function createYouTubePlatform() {
    const auth = new YouTubeAuth();
    const quota = await new QuotaLedger({
        limit: config.youtube.dailyUnits,
        reserve: config.youtube.reserveUnits
    }).load();

    const api = new YouTubeApi({ auth, quota });

    // Resolve the channel the bot speaks as, so it never answers itself.
    let ownChannelId = config.youtube.botChannelId || null;

    try {
        const token = await auth.accessToken();
        const response = await fetch(
            'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true&maxResults=50',
            { headers: { authorization: `Bearer ${token}` } }
        );

        if (response.ok) {
            quota.charge('channels.list');
            const channels = (await response.json())?.items ?? [];

            if (channels.length === 0) {
                logger.warn('The authorized Google account has no YouTube channel — it cannot post in chat.');
            } else if (ownChannelId) {
                const named = channels.find((c) => c.id === ownChannelId);
                logger.info(
                    `YouTube posting as "${named?.snippet?.title ?? 'unknown'}" (${ownChannelId}, from YT_BOT_CHANNEL_ID)`
                );
                if (!named) {
                    logger.warn(
                        `YT_BOT_CHANNEL_ID is ${ownChannelId}, which this token does not own. ` +
                            `It owns: ${channels.map((c) => `${c.snippet?.title} (${c.id})`).join(', ')}`
                    );
                }
            } else if (channels.length === 1) {
                ownChannelId = channels[0].id;
                logger.info(`YouTube posting as "${channels[0].snippet?.title}" (${ownChannelId})`);
            } else {
                // Ambiguous: Google does not document which channel a
                // device-flow token speaks as when an account owns several.
                ownChannelId = channels[0].id;
                logger.warn(
                    `The authorized account owns ${channels.length} YouTube channels, so which one the bot ` +
                        `posts as is ambiguous. Assuming "${channels[0].snippet?.title}" (${ownChannelId}). ` +
                        `Set YT_BOT_CHANNEL_ID to be sure. Owned: ` +
                        channels.map((c) => `${c.snippet?.title} (${c.id})`).join(', ')
                );
            }
        } else {
            logger.warn(`Could not resolve the bot's own YouTube channel (HTTP ${response.status})`);
        }
    } catch (err) {
        // An auth failure here is worth surfacing loudly: nothing else will work.
        throw new Error(`YouTube authorization failed.\n  ${err.message}`);
    }

    const chat = new YouTubeChat({ api, ownChannelId });

    const caps = capabilities({
        [CAP.MODERATION]: {
            async ban(user) {
                const channelId = await resolveChannelId(user, chat);
                await api.banUser(chat.liveChatId, channelId);
                return { displayName: user.displayName ?? channelId };
            },
            async timeout(user, seconds) {
                const channelId = await resolveChannelId(user, chat);
                await api.banUser(chat.liveChatId, channelId, { durationSeconds: seconds });
                return { displayName: user.displayName ?? channelId };
            },
            // liveChatBans.delete needs the ban resource id, which the API
            // only returns at ban time. Without storing those, unban is not
            // something this can offer honestly.
            unban: null
        },
        [CAP.DELETE_MESSAGE]: (messageId) => api.deleteMessage(messageId),
        [CAP.STREAM_INFO]: () => api.getStreamStatus(chat.videoId)
    });

    return { name: 'youtube', chat, api, quota, caps, ownChannelId };
}

/**
 * YouTube moderation works on channel ids, not names.
 *
 * There is no name lookup in the Data API, so the only reliable source is a
 * viewer who has spoken in this chat. The caller passes the user object from
 * a recent message; a bare name cannot be resolved and says so.
 */
async function resolveChannelId(user) {
    const channelId = typeof user === 'string' ? user : user?.id;
    if (!channelId || !channelId.startsWith('UC')) {
        throw new Error(
            'YouTube moderation needs a channel id, which is only available for someone who has ' +
                'posted in this chat. Reply to their message or use YouTube Studio.'
        );
    }
    return channelId;
}
