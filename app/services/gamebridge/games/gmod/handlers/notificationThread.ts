import * as Discord from "discord.js";

import { logger } from "#lib/logger";

const log = logger(import.meta);

export async function openNotificationThread(
	client: Discord.Client,
	channelId: string
): Promise<Discord.ThreadChannel | undefined> {
	let channel: Discord.Channel | null;
	try {
		channel = await client.channels.fetch(channelId);
	} catch (error) {
		log.error(error, `failed fetching notification thread ${channelId}`);
		return undefined;
	}

	if (!channel || !(channel instanceof Discord.ThreadChannel)) {
		log.warn(`notification channel ${channelId} is not a thread`);
		return undefined;
	}

	try {
		if (channel.locked) await channel.setLocked(false, "metaconcord: reopening notification thread");
		if (channel.archived) await channel.setArchived(false, "metaconcord: reopening notification thread");
		if (channel.type === Discord.ChannelType.PrivateThread && !channel.joined) await channel.join();
	} catch (error) {
		log.error(error, `failed reopening notification thread ${channelId}`);
	}

	return channel;
}
