import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(here, '..');

const str = (name, fallback = '') => (process.env[name] ?? fallback).trim();
const num = (name, fallback) => {
    const raw = str(name);
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
};
const bool = (name, fallback) => {
    const raw = str(name).toLowerCase();
    if (!raw) return fallback;
    return ['1', 'true', 'yes', 'on', 'enabled'].includes(raw);
};
const list = (name) =>
    str(name)
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);

/** Strip a `#` prefix and lowercase, so `#RogueDubz` and `roguedubz` both work. */
const channelName = str('CHANNEL_NAME').replace(/^#/, '').toLowerCase();

export const config = {
    twitch: {
        clientId: str('TWITCH_CLIENT_ID'),
        clientSecret: str('TWITCH_CLIENT_SECRET'),
        botUsername: str('BOT_USERNAME').toLowerCase(),
        channelName,
        authorizedUsers: list('AUTHORIZED_USERS'),

        /**
         * A static chat token for the bot account, used for chat only.
         *
         * This exists for the case where you control the channel but not the bot
         * account's login -- a generator token from v1 still authenticates chat
         * fine, so the bot keeps its own name in chat while Helix and EventSub
         * run on the broadcaster's refreshing token. `OAUTH_TOKEN` is read as a
         * fallback so an existing v1 deployment needs no new variable.
         *
         * It cannot refresh. If Twitch ever revokes it, chat stops and you will
         * need the bot account's login (or switch to running as the broadcaster).
         */
        botChatToken: str('BOT_CHAT_TOKEN') || str('OAUTH_TOKEN'),

        /**
         * A static token authorizing Twitch API calls, in place of a refreshing one.
         *
         * Device-code refresh tokens are single-use, so seeding one through an
         * environment variable only works if the rotated replacement lands on
         * durable storage -- which makes a persistent volume mandatory, and
         * makes a missing volume fail in a confusing way one deploy later.
         *
         * An implicit-grant token sidesteps all of it: no refresh token to
         * rotate, nothing to persist, no volume required. It needs no client
         * secret and works with a Public app. `npm run auth` can mint one.
         *
         * Whoever authorizes it must moderate the channel for the moderation
         * scopes to do anything.
         */
        apiToken: str('TWITCH_API_TOKEN')
    },

    ai: {
        apiKey: str('ANTHROPIC_API_KEY'),
        // Verified against platform.claude.com: dateless IDs are pinned snapshots.
        model: str('CLAUDE_MODEL', 'claude-sonnet-5-5'),
        // Sonnet 5.5 defaults to `high`; chat wants latency, so step down.
        effort: str('CLAUDE_EFFORT', 'low'),
        maxTokens: num('CLAUDE_MAX_TOKENS', 1024),
        enabledAtBoot: bool('AI_ENABLED', true),
        // Per-user cooldown on !chefbot.
        cooldownMs: num('AI_COOLDOWN_MS', 10_000),
        // Hard ceiling so a troll with a stopwatch can't run up a bill.
        dailyUsdCap: num('AI_DAILY_USD_CAP', 2),
        // Rolling chat lines handed to Claude as context.
        memoryWindow: num('AI_MEMORY_WINDOW', 25),
        // Reply when chat says the bot's name, not just on !chefbot.
        respondToMentions: bool('AI_RESPOND_TO_MENTIONS', true),
        mentionCooldownMs: num('AI_MENTION_COOLDOWN_MS', 30_000),

        /**
         * Extra names chat uses for the bot, beyond BOT_USERNAME.
         *
         * Digits and separators are handled automatically, so `lilchefb0t`
         * already covers "LilChefBot" and "lil chef bot". This is for names
         * that are not a spelling of the username -- "chefbot" is the default
         * because it is what the !chefbot command is called, and people drop
         * the "!" when they are just talking to it.
         *
         * Keep them distinctive. A short generic alias like "chef" would fire
         * constantly in a cooking channel.
         */
        aliases: list('BOT_ALIASES').length > 0 ? list('BOT_ALIASES') : ['chefbot', 'lilchef'],
        // AI-written raid/sub/cheer shoutouts (falls back to templates when off).
        eventReactions: bool('AI_EVENT_REACTIONS', true),

        // Minimum bits before the bot reacts to a cheer. Cheers arrive as
        // ordinary chat messages, so without a floor every 1-bit emote in a
        // busy chat would trigger a reaction. 0 disables cheer reactions.
        cheerThreshold: num('AI_CHEER_THRESHOLD', 100)
    },

    /**
     * YouTube Live chat, as a second platform alongside Twitch.
     *
     * Everything here is optional: with no YT_REFRESH_TOKEN the bot runs
     * Twitch-only, exactly as before.
     *
     * Only OAuth credentials are needed, no separate API key -- the `youtube`
     * scope covers the public reads too, and one credential is one fewer thing
     * to rotate.
     */
    youtube: {
        clientId: str('YT_CLIENT_ID'),
        clientSecret: str('YT_CLIENT_SECRET'),
        refreshToken: str('YT_REFRESH_TOKEN'),

        /** The channel to watch: the UC... id from the channel's URL. */
        channelId: str('YT_CHANNEL_ID'),

        /**
         * The bot's OWN channel id, used to ignore its own messages.
         *
         * Normally discovered automatically. Set it explicitly when the
         * authorizing Google account owns more than one YouTube channel:
         * `channels.list?mine=true` can return several and there is no
         * documented way to tell which one a device-flow token speaks as, so
         * guessing risks the bot either answering itself or filtering the
         * wrong person.
         */
        botChannelId: str('YT_BOT_CHANNEL_ID'),

        /**
         * Admins on YouTube, by channel id.
         *
         * Not by display name: YouTube display names are not unique and can be
         * changed at will, so matching on one would let anybody claim admin.
         */
        adminChannelIds: list('YT_ADMIN_CHANNEL_IDS'),

        /** Daily unit allowance. Raise it only after Google grants an increase. */
        dailyUnits: num('YT_DAILY_UNITS', 10_000),

        /** Units held back so the bot can still reply once listening has run long. */
        reserveUnits: num('YT_RESERVE_UNITS', 200),

        /**
         * Seconds between chat reads at full budget, in ms.
         *
         * The dominant cost: 10s is 1,800 units an hour and covers about ten
         * hours a day; 15s covers about fifteen. Raise it if !yt-status shows
         * the budget running low on long streaming days.
         */
        minReadIntervalMs: num('YT_MIN_READ_INTERVAL_MS', 10_000),

        /** How often to check whether the channel has gone live, in ms. */
        livePollMs: num('YT_LIVE_POLL_MS', 5 * 60 * 1000),

        /** Stop listening after this many minutes with the stream offline. */
        idleShutdownMinutes: num('YT_IDLE_SHUTDOWN_MINUTES', 10)
    },

    socials: {
        discord: str('DISCORD_INVITE'),
        twitter: str('TWITTER_HANDLE'),
        youtube: str('YOUTUBE_CHANNEL')
    },

    autopost: {
        enabledAtBoot: bool('AUTOPOST_ENABLED', false),
        intervalMs: num('AUTOPOST_INTERVAL_MS', 10 * 60 * 1000)
    },

    port: num('PORT', 3000),

    /**
     * Where tokens, the spend ledger and viewer notes live.
     *
     * Must survive restarts: device-code refresh tokens are single-use, so a
     * container that comes back with a stale copy would try to redeem a spent
     * token. Railway sets RAILWAY_VOLUME_MOUNT_PATH for an attached volume, so
     * honouring it means the deploy works without extra configuration.
     */
    dataDir: str('DATA_DIR') || str('RAILWAY_VOLUME_MOUNT_PATH') || path.join(projectRoot, 'data'),

    /**
     * Where that path came from, so startup can say whether state will survive.
     *
     * The project-relative default is correct locally and a trap on a PaaS: it
     * lives inside the container image, so it persists across restarts but is
     * wiped by the next deploy -- long enough to look like it works.
     */
    dataDirSource: str('DATA_DIR')
        ? 'DATA_DIR'
        : str('RAILWAY_VOLUME_MOUNT_PATH')
          ? 'RAILWAY_VOLUME_MOUNT_PATH (attached volume)'
          : 'project default (NOT durable on a PaaS)',

    dataDirIsDurable: Boolean(str('DATA_DIR') || str('RAILWAY_VOLUME_MOUNT_PATH')),

    personaFile: path.join(projectRoot, 'persona.md'),

    /**
     * First-boot bootstrap for hosts with no interactive shell.
     *
     * `npm run auth` prints these. Setting them lets a fresh container adopt an
     * existing authorization instead of needing someone to sit at a terminal.
     * Once the bot has written its own token file, these are ignored.
     */
    bootstrap: {
        botRefreshToken: str('BOT_REFRESH_TOKEN'),
        broadcasterRefreshToken: str('BROADCASTER_REFRESH_TOKEN'),
        moderatorRefreshToken: str('MODERATOR_REFRESH_TOKEN')
    }
};

export const paths = {
    tokens: path.join(config.dataDir, 'tokens.json'),
    budget: path.join(config.dataDir, 'budget.json'),
    notes: path.join(config.dataDir, 'notes.json'),
    ytQuota: path.join(config.dataDir, 'yt-quota.json')
};

/** True when enough is configured to attempt a YouTube connection. */
export const youtubeEnabled = () =>
    Boolean(config.youtube.clientId && config.youtube.refreshToken && config.youtube.channelId);

/**
 * Collect every configuration problem at once rather than failing on the first.
 * Returns { fatal: string[], warnings: string[] }.
 */
export function validateConfig() {
    const fatal = [];
    const warnings = [];

    if (!config.twitch.clientId) {
        fatal.push('TWITCH_CLIENT_ID is missing — register an app at dev.twitch.tv/console/apps');
    }
    if (!config.twitch.botUsername) fatal.push('BOT_USERNAME is missing');
    if (!config.twitch.channelName) fatal.push('CHANNEL_NAME is missing');

    if (config.twitch.apiToken) {
        warnings.push(
            'Using a static token for Twitch API calls. No refresh and no volume needed, ' +
                'but it cannot be renewed — if Twitch revokes it, re-run `npm run auth`.'
        );
    }

    if (config.twitch.botChatToken) {
        warnings.push(
            'Using a static chat token for the bot account. Chat will post as the bot, ' +
                'while moderation, followage and EventSub run on the broadcaster token. ' +
                'That token cannot refresh — if Twitch revokes it, chat stops.'
        );
    }

    if (!config.ai.apiKey) {
        warnings.push('ANTHROPIC_API_KEY is not set — !chefbot and AI event reactions are disabled');
    }
    // TWITCH_CLIENT_SECRET is intentionally not required. `npm run auth` uses
    // Device Code Flow, which registers a public client, and public clients
    // refresh their tokens without a secret.
    if (config.twitch.authorizedUsers.length === 0) {
        warnings.push('AUTHORIZED_USERS is empty — admin commands are unavailable to everyone');
    }
    if (!config.socials.discord) warnings.push('DISCORD_INVITE is not set — !discord will be unhelpful');
    if (config.ai.dailyUsdCap <= 0) {
        warnings.push('AI_DAILY_USD_CAP is 0 or negative — all AI requests will be refused');
    }

    // Partial YouTube config is almost always a half-finished setup rather than
    // an intentional state, so name the missing piece instead of staying quiet.
    const ytFields = {
        YT_CLIENT_ID: config.youtube.clientId,
        YT_REFRESH_TOKEN: config.youtube.refreshToken,
        YT_CHANNEL_ID: config.youtube.channelId
    };
    const ytSet = Object.entries(ytFields).filter(([, v]) => v);
    if (ytSet.length > 0 && ytSet.length < Object.keys(ytFields).length) {
        const missing = Object.entries(ytFields)
            .filter(([, v]) => !v)
            .map(([k]) => k);
        warnings.push(`YouTube is partly configured — missing ${missing.join(', ')}. Staying Twitch-only.`);
    }

    const validEfforts = ['low', 'medium', 'high'];
    if (!validEfforts.includes(config.ai.effort)) {
        // `between_tools` thinking (our latency setting) is rejected above `high`.
        warnings.push(
            `CLAUDE_EFFORT="${config.ai.effort}" is outside ${validEfforts.join('/')} — ` +
                'higher levels are rejected alongside the low-latency thinking mode. Falling back to "low".'
        );
        config.ai.effort = 'low';
    }

    return { fatal, warnings };
}
