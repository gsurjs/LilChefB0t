import { logger } from '../logger.js';
import { config } from '../config.js';

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DEVICE_ENDPOINT = 'https://oauth2.googleapis.com/device/code';

/**
 * The scope the bot needs.
 *
 * `youtube` covers reading live chat, sending messages and issuing bans. The
 * narrower `youtube.force-ssl` would also do, but Google's device flow does
 * not accept it -- only `youtube` and `youtube.readonly` -- and the device
 * flow is what lets this be authorized without running a redirect server.
 */
export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube';

/** Refresh a little early, so a request never races the expiry. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * Holds the YouTube access token and renews it on demand.
 *
 * Unlike Twitch's device-code tokens, Google refresh tokens are **not**
 * single-use: the same one keeps working, so it can live in an environment
 * variable and needs no persistent volume. The traps are different ones:
 *
 *  - An OAuth app left in "Testing" publishing status issues refresh tokens
 *    that expire after 7 days. Production status is required for a bot.
 *  - A refresh token unused for six months is revoked, as is an OAuth client
 *    left idle for six months.
 *
 * Both surface as `invalid_grant`, so that error gets its own explanation
 * rather than being reported as a generic auth failure.
 */
export class YouTubeAuth {
    #accessToken = null;
    #expiresAt = 0;
    #inflight = null;
    #refreshCount = 0;

    constructor({
        clientId = config.youtube.clientId,
        clientSecret = config.youtube.clientSecret,
        refreshToken = config.youtube.refreshToken,
        fetchImpl = fetch
    } = {}) {
        this.clientId = clientId;
        this.clientSecret = clientSecret;
        this.refreshToken = refreshToken;
        this.fetch = fetchImpl;
    }

    get refreshCount() {
        return this.#refreshCount;
    }

    /** A valid access token, refreshing if the cached one is near expiry. */
    async accessToken() {
        if (this.#accessToken && Date.now() < this.#expiresAt - EXPIRY_MARGIN_MS) {
            return this.#accessToken;
        }
        // Collapse concurrent refreshes; the chat loop and a command can both
        // need a token in the same tick.
        this.#inflight ??= this.#refresh().finally(() => {
            this.#inflight = null;
        });
        return this.#inflight;
    }

    async #refresh() {
        if (!this.refreshToken) {
            throw new Error('YT_REFRESH_TOKEN is not set. Run `npm run auth` and choose YouTube.');
        }

        const body = new URLSearchParams({
            client_id: this.clientId,
            grant_type: 'refresh_token',
            refresh_token: this.refreshToken
        });
        // Optional for some client types, required for others; send when present.
        if (this.clientSecret) body.set('client_secret', this.clientSecret);

        let response;
        try {
            response = await this.fetch(TOKEN_ENDPOINT, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body
            });
        } catch (err) {
            throw new Error(`Could not reach Google to refresh the YouTube token: ${err.message}`);
        }

        const payload = await response.json().catch(() => ({}));

        if (!response.ok) {
            throw new Error(describeTokenError(response.status, payload));
        }
        if (!payload.access_token) {
            throw new Error('Google returned no access token.');
        }

        this.#accessToken = payload.access_token;
        // expires_in is seconds; Google's own docs only give sample values, so
        // trust the response rather than assuming an hour.
        this.#expiresAt = Date.now() + (payload.expires_in ?? 3600) * 1000;
        this.#refreshCount += 1;

        logger.debug(`YouTube access token refreshed (valid ${payload.expires_in ?? '?'}s)`);
        return this.#accessToken;
    }
}

/** Turn Google's terse OAuth errors into something actionable. */
export function describeTokenError(status, payload) {
    const code = payload?.error ?? `HTTP ${status}`;
    const detail = payload?.error_description ? ` (${payload.error_description})` : '';

    if (code === 'invalid_grant') {
        return (
            `Google rejected the YouTube refresh token: invalid_grant${detail}.\n` +
            '  The usual causes, in order of likelihood:\n' +
            '    1. The OAuth consent screen is still in "Testing" — those refresh tokens\n' +
            '       expire after 7 days. Set it to "In production" in Google Cloud Console.\n' +
            '    2. Access was revoked, or the token went unused for six months.\n' +
            '    3. The OAuth client was deleted after six months of inactivity.\n' +
            '  Fix the cause first, then re-run `npm run auth` for a fresh token.'
        );
    }
    if (code === 'invalid_client') {
        return `Google rejected the YouTube client credentials: invalid_client${detail}. Check YT_CLIENT_ID and YT_CLIENT_SECRET.`;
    }
    if (code === 'unauthorized_client') {
        return (
            `Google rejected this client for the refresh grant: unauthorized_client${detail}. ` +
            'The OAuth client type must be "TVs and Limited Input devices" for `npm run auth`.'
        );
    }
    return `Google token request failed: ${code}${detail}`;
}

/**
 * Start the device flow: returns the code the user types at google.com/device.
 *
 * Used by `npm run auth`; the bot itself never calls this.
 */
export async function startDeviceFlow(clientId, fetchImpl = fetch) {
    const response = await fetchImpl(DEVICE_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, scope: YOUTUBE_SCOPE })
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(
            `Google refused to start the device flow: ${payload.error ?? response.status}` +
                `${payload.error_description ? ` (${payload.error_description})` : ''}.\n` +
                '  The OAuth client type must be "TVs and Limited Input devices".'
        );
    }
    return payload;
}

/**
 * Exchange a device code for tokens.
 * Returns null while the user has not finished authorizing yet.
 */
export async function pollDeviceFlow({ clientId, clientSecret, deviceCode, fetchImpl = fetch }) {
    const body = new URLSearchParams({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
    });
    if (clientSecret) body.set('client_secret', clientSecret);

    const response = await fetchImpl(TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body
    });
    const payload = await response.json().catch(() => ({}));

    if (response.ok) return payload;

    // 428 pending and 403 slow_down are both "keep waiting".
    if (payload.error === 'authorization_pending' || payload.error === 'slow_down') return null;
    if (payload.error === 'access_denied') throw new Error('Authorization was denied in the browser.');
    if (payload.error === 'expired_token') throw new Error('The device code expired before it was authorized.');

    throw new Error(describeTokenError(response.status, payload));
}
