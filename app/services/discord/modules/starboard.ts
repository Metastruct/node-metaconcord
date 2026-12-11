import type { DiscordBot } from "../index.ts";

export default function StarboardLoader(bot: DiscordBot): void {
	bot.discord.on("messageReactionAdd", async reaction => {
		if (reaction.partial) {
			try {
				reaction = await reaction.fetch();
			} catch {
				return;
			}
		}
		await bot
			.tryOrFailService("Starboard")
			.handleReactionAdded(reaction);
	});
}
