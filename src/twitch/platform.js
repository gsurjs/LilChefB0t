import { capabilities, CAP } from '../platform.js';
import { createAuthProvider, createChatAuthProvider } from './auth.js';
import { TwitchApi } from './api.js';
import { ChatBridge } from './chat.js';

/**
 * Assemble the Twitch side and declare its capabilities.
 *
 * Twitch is the richer platform here: everything the command layer knows how
 * to ask for exists, so this declares the full set. The value of going
 * through the same interface as YouTube is that commands stop needing to know
 * which platform they are running on.
 */
export async function createTwitchPlatform() {
    const { provider, vault, knownUserIds } = await createAuthProvider();
    const chatProvider = await createChatAuthProvider(provider);
    const api = await new TwitchApi(provider, { knownUserIds }).init();
    const chat = new ChatBridge(chatProvider);

    const caps = capabilities({
        [CAP.MODERATION]: {
            ban: (user, reason) => api.banUser(nameOf(user), reason),
            timeout: (user, seconds, reason) => api.timeoutUser(nameOf(user), seconds, reason),
            unban: (user) => api.unbanUser(nameOf(user))
        },
        [CAP.CLEAR_CHAT]: () => api.clearChat(),
        [CAP.DELETE_MESSAGE]: (messageId) => api.clearChat(messageId),
        [CAP.STREAM_INFO]: () => api.getStreamStatus(),
        [CAP.FOLLOWAGE]: (userName) => api.getFollowage(userName),
        [CAP.CLIPS]: (count) => api.getRecentClips(count),
        [CAP.SHOUTOUT]: (userName) => api.getShoutoutInfo(userName)
    });

    return { name: 'twitch', chat, api, caps, vault, provider };
}

/** Commands may pass a raw name or a normalised user object. */
const nameOf = (user) => (typeof user === 'string' ? user : (user?.userName ?? ''));
