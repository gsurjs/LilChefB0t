import { createRequire } from 'node:module';

import { config, validateConfig, paths, youtubeEnabled } from './config.js';
import { logger } from './logger.js';
import { createTwitchPlatform } from './twitch/platform.js';
import { createYouTubePlatform } from './youtube/platform.js';
import { EventBridge } from './twitch/events.js';
import { Persona } from './ai/persona.js';
import { ChatMemory } from './ai/memory.js';
import { SpendLedger } from './ai/budget.js';
import { buildTools } from './ai/tools.js';
import { ClaudeClient } from './ai/client.js';
import { CommandRegistry } from './commands/registry.js';
import { funCommands } from './commands/fun.js';
import { socialCommands } from './commands/social.js';
import { infoCommands } from './commands/info.js';
import { aiCommands, formatAiReply } from './commands/ai.js';
import { modCommands } from './commands/mod.js';
import { adminCommands } from './commands/admin.js';
import { AutoPoster } from './autopost.js';
import { startHealthServer } from './health.js';
import { pick } from './util.js';
import { buildMentionMatcher } from './mention.js';

const { version } = createRequire(import.meta.url)('../package.json');

/** Per-user cooldown for name-mention replies, kept separate from !chefbot. */
const mentionCooldowns = new Map();

function mentionAllowed(username) {
    const last = mentionCooldowns.get(username) ?? 0;
    if (Date.now() - last < config.ai.mentionCooldownMs) return false;
    mentionCooldowns.set(username, Date.now());
    return true;
}

/** Does this message address the bot by name? Built once, at startup. */
const addressesBot = buildMentionMatcher([config.twitch.botUsername, ...config.ai.aliases]);

async function main() {
    const { fatal, warnings } = validateConfig();
    for (const warning of warnings) logger.warn(warning);
    if (fatal.length > 0) {
        logger.error('Cannot start:');
        for (const problem of fatal) logger.error(`  • ${problem}`);
        process.exit(1);
    }

    // --- Platforms ---------------------------------------------------------
    // Twitch is required; YouTube joins only when configured. Both expose the
    // same interface, so everything below this point is platform-neutral.
    const twitch = await createTwitchPlatform();
    const { chat, api: twitchApi, vault } = twitch;
    const platforms = [twitch];

    if (youtubeEnabled()) {
        try {
            platforms.push(await createYouTubePlatform());
        } catch (err) {
            // YouTube is an addition, never a reason to take Twitch down.
            logger.error(`YouTube setup failed, continuing on Twitch only:\n  ${err.message}`);
        }
    } else {
        logger.info('YouTube not configured — Twitch only');
    }

    // --- AI ---------------------------------------------------------------
    const persona = await new Persona().load();
    persona.watchForChanges();
    const memory = await new ChatMemory().load();
    const ledger = await new SpendLedger().load();
    const tools = buildTools({ twitchApi, memory });
    const ai = new ClaudeClient({ persona, memory, ledger, tools });

    // --- Commands ---------------------------------------------------------
    const registry = new CommandRegistry()
        .registerAll(funCommands())
        .registerAll(socialCommands())
        .registerAll(infoCommands())
        .registerAll(aiCommands())
        .registerAll(modCommands())
        .registerAll(adminCommands())
        .startPruning();

    const autopost = new AutoPoster({ chat, twitchApi });

    const bot = {
        version,
        startedAt: Date.now(),
        state: { aiEnabled: config.ai.enabledAtBoot && Boolean(config.ai.apiKey), streamLive: false },
        api: twitchApi,
        chat,
        ai,
        memory,
        ledger,
        registry,
        persona,
        autopost,
        platforms,
        get recentChatters() {
            return memory.recentChatters;
        },
        events: null,
        say: (text) => chat.say(text),
        shutdown: (code) => void shutdown(code)
    };

    // --- Message pipeline -------------------------------------------------
    // One handler, attached to every platform. `platform` carries the chat
    // transport and the capability set, so nothing here branches on a name
    // except where the platforms genuinely differ.
    const handleMessage = (platform) => async ({ username, user, text, msg }) => {
        logger.debug(`[${platform.name}] <${user.displayName}> ${text}`);

        // Every message feeds the rolling window, so a reply three messages
        // later still knows what the room was talking about.
        memory.remember({ username, displayName: user.displayName, text });
        memory.sawChatter({ platform: platform.name, id: user.id, userName: username, displayName: user.displayName });

        const ctx = {
            platform: platform.name,
            caps: platform.caps,
            chat: platform.chat,
            channel: platform.chat.channel,
            user,
            text,
            msg,
            bot,
            reply: async (response) => {
                await platform.chat.reply(response, msg);
                memory.remember({
                    username: config.twitch.botUsername,
                    displayName: 'LilChef',
                    text: response,
                    isBot: true
                });
            },
            say: (response) => platform.chat.say(response)
        };

        if (await registry.dispatch(ctx)) return;

        // Twitch delivers cheers as ordinary messages carrying bits.
        if (platform.name === 'twitch' && msg.isCheer && (await bot.events?.handleCheer(msg, user))) return;

        // Greet genuinely new chatters. Twitch flags this itself; YouTube has
        // no equivalent, so it simply never fires there.
        if (platform.name === 'twitch' && msg.isFirst) {
            logger.info(`First-time chatter: ${user.displayName}`);
            await ctx.reply(
                pick([
                    `👋 First time in the kitchen, @${user.displayName}? Welcome in!`,
                    `🧑🏻‍🍳 Fresh face! Welcome @${user.displayName}, make yourself at home.`
                ])
            );
            return;
        }

        // Someone talking to the bot by name, without a command.
        if (config.ai.respondToMentions && bot.state.aiEnabled && config.ai.apiKey && addressesBot(text)) {
            // Keyed per platform, so the same person on both does not silence
            // themselves on one by using the other.
            if (!mentionAllowed(`${platform.name}:${username}`)) {
                logger.debug(`Mention from ${username} suppressed by cooldown`);
                return;
            }
            logger.info(`[${platform.name}] Mention from ${user.displayName}: ${text}`);
            const result = await ai.ask({
                username,
                displayName: user.displayName,
                question: text,
                platform: platform.name
            });
            for (const line of formatAiReply(result, user.displayName)) {
                await ctx.reply(line);
            }
        }
    };

    for (const platform of platforms) platform.chat.onMessage(handleMessage(platform));

    for (const platform of platforms) await platform.chat.connect();

    // --- EventSub ---------------------------------------------------------
    bot.events = new EventBridge({ twitchApi, chat, ai, state: bot.state }).start();

    if (config.autopost.enabledAtBoot) autopost.start();

    const health = startHealthServer(bot);

    const status = await twitchApi.getStreamStatus().catch(() => ({ live: false }));
    bot.state.streamLive = status.live;

    logger.banner(`LilChef v${version} is cooking`, [
        `Channel:    #${config.twitch.channelName} (${status.live ? '🔴 LIVE' : 'offline'})`,
        `Bot:        ${config.twitch.botUsername}`,
        `Commands:   ${registry.size} registered`,
        `AI:         ${
            config.ai.apiKey
                ? `${config.ai.model} @ effort=${config.ai.effort} (${bot.state.aiEnabled ? 'on' : 'off'})`
                : 'not configured'
        }`,
        `Budget:     $${config.ai.dailyUsdCap.toFixed(2)}/day`,
        `Data:       ${config.dataDir} [${config.dataDirSource}]`,
        `Events:     ${bot.events.activeNames.join(', ') || 'none'}`,
        `Platforms:  ${platforms.map((p) => p.name).join(', ')}`,
        `Admins:     ${config.twitch.authorizedUsers.join(', ') || 'none'}`,
        `Autopost:   ${autopost.isEnabled ? 'on' : 'off (!autopost on)'}`
    ]);

    // --- Shutdown ---------------------------------------------------------
    let shuttingDown = false;
    async function shutdown(code = 0) {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info('Shutting down...');

        autopost.stop();
        registry.stop();
        persona.close();
        bot.events?.stop();
        for (const platform of platforms) platform.chat.quit();
        health.close();

        // Flush everything we would otherwise lose: spend ledger, viewer notes,
        // any token refreshed in the last second, and the YouTube quota count.
        await Promise.allSettled([
            ledger.close(),
            memory.close(),
            vault.close(),
            ...platforms.map((p) => p.quota?.close()).filter(Boolean)
        ]);
        logger.info('Clean exit.');
        process.exit(code);
    }

    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, () => {
            logger.info(`Received ${signal}`);
            void shutdown(0);
        });
    }

    // Never die silently: log, flush, then let the host restart us.
    process.on('unhandledRejection', (reason) => logger.error('Unhandled rejection:', reason));
    process.on('uncaughtException', (err) => {
        logger.error('Uncaught exception:', err);
        void shutdown(1);
    });
}

main().catch((err) => {
    logger.error(`Startup failed: ${err.message}`);
    if (err.message.includes('npm run auth')) {
        logger.error(`  Token file expected at: ${paths.tokens}`);
    } else {
        logger.debug(err.stack);
    }
    process.exit(1);
});
