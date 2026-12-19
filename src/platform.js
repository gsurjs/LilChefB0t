/**
 * What the command layer is allowed to assume about a chat platform.
 *
 * Twitch and YouTube overlap less than they look. Twitch has raids, followage
 * and a clear-chat; YouTube has none of those but does have per-message
 * deletion and Super Chats. Rather than make every command branch on a
 * platform name, each adapter declares the capabilities it actually has and
 * commands check for the one they need.
 *
 * A missing capability is a normal state, not an error: the command says so
 * in chat and nothing throws.
 */

/** A viewer, normalised across platforms. */
export function normaliseUser({
    id,
    userName,
    displayName,
    isMod = false,
    isBroadcaster = false,
    isAdmin = false,
    isSubscriber = false
}) {
    return {
        id,
        // Stable and unique on its platform. Used for cooldowns and notes, so
        // it must not be something a viewer can change at will.
        userName: String(userName).toLowerCase(),
        displayName: displayName || userName,
        isMod,
        isBroadcaster,
        isAdmin,
        isSubscriber
    };
}

/**
 * Build the capability set for an adapter.
 *
 * Anything omitted is absent; `has()` is the single place that decides, so a
 * capability cannot be half-declared.
 */
export function capabilities(declared = {}) {
    return {
        ...declared,
        has(name) {
            return Boolean(declared[name]);
        },
        /** Human-readable reason for a command to decline. */
        missing(name, platform) {
            return `that isn't available on ${platform === 'youtube' ? 'YouTube' : 'Twitch'}.`;
        }
    };
}

/** Capability names, so a typo is a reference error rather than silence. */
export const CAP = {
    MODERATION: 'moderation',
    TIMEOUT: 'timeout',
    CLEAR_CHAT: 'clearChat',
    DELETE_MESSAGE: 'deleteMessage',
    STREAM_INFO: 'streamInfo',
    FOLLOWAGE: 'followage',
    CLIPS: 'clips',
    SHOUTOUT: 'shoutout'
};
