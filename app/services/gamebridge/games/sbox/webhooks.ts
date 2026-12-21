import type * as Discord from "discord.js";

import { logger } from "#lib/logger";
import type SboxConnection from "./SboxConnection.ts";

const log = logger(import.meta);

const webhooks = new WeakMap<SboxConnection, Promise<Discord.Webhook | undefined>>();

export const chatWebhook = (server: SboxConnection): Promise<Discord.Webhook | undefined> => {
	let pending = webhooks.get(server);
	if (!pending) {
		pending = (async () => {
			const discord = server.discord;
			const guild = await discord.guilds.fetch(discord.config.bot.primaryGuildId);
			const channelId = discord.config.channels.sboxRelay;
			const channel = guild?.channels.cache.get(channelId) ??
				await guild?.channels.fetch(channelId);
			if (!channel || !("fetchWebhooks" in channel) || !("createWebhook" in channel)) return;
			const relay = channel as Discord.TextChannel;

			// only reuse a webhook this bot owns - a foreign webhook's token isn't
			// exposed to us, so it can't be used to post through
			const hooks = await relay.fetchWebhooks();
			const webhook = hooks.find(hook => hook.owner?.id === discord.user?.id && hook.token);
			return webhook ?? await relay.createWebhook({ name: "Metaconcord chat" });
		})();
		pending.catch(error => {
			webhooks.delete(server);
			log.error(error, "failed to resolve the sbox chat webhook");
		});
		webhooks.set(server, pending);
	}
	return pending;
};
