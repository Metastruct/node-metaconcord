import * as Discord from "discord.js";

import { f } from "#utils";
import type RconResponse from "#/app/services/gamebridge/games/gmod/handlers/structures/RconResponse.ts";
import { EphemeralResponse, type SlashCommand } from "#/extensions/discord.ts";

import servers from "#config/gmod.servers.json" with { type: "json" };

export const SlashLuaCommand: SlashCommand = {
	options: {
		name: "l",
		description: "Executes lua on one of the gmod servers",
		default_member_permissions: "0",
		options: [
			{
				type: Discord.ApplicationCommandOptionType.String,
				name: "code",
				description: "The code to run",
				required: true,
			},
			{
				type: Discord.ApplicationCommandOptionType.Integer,
				name: "server",
				description: "The server to run the code on",
				choices: servers.map(s => {
					return { name: s.name, value: s.id };
				}),
				required: true,
			},
			{
				type: Discord.ApplicationCommandOptionType.String,
				name: "realm",
				description: "The realm to run the code on",
				choices: [
					{
						name: "server",
						value: "sv",
					},
					{
						name: "shared",
						value: "sh",
					},
					{
						name: "clients",
						value: "cl",
					},
				],
			},
		],
	},

	async execute(ctx, bot) {
		const bridge = bot.bridge;
		if (!bridge) {
			ctx.reply(EphemeralResponse("GameBridge is missing :("));
			return;
		}
		await ctx.deferReply();
		const code = ctx.options.getString("code", true).replaceAll(/```(?:lua\n?)?/g, "");
		const server = bridge.servers.gmod.get(ctx.options.getInteger("server", true));
		if (!server) {
			await ctx.followUp(EphemeralResponse("That server isn't a GMod server."));
			return;
		}
		const realm = ctx.options.getString("realm") ?? "sv";

		try {
			const res = await server.sendLua(
				code,
				realm as RconResponse["realm"],
				ctx.user.displayName ?? "???"
			);

			if (!res) {
				ctx.followUp(EphemeralResponse("Server isn't connected:("));
				return;
			}

			const embed = new Discord.EmbedBuilder();
			embed.setAuthor({ name: server.config.name, iconURL: server.discordIcon });
			embed.setDescription(`\`\`\`lua\n${code.slice(0, 1999)}\`\`\``);
			embed.setColor(res.data.errors.length > 0 ? [255, 0, 0] : [0, 255, 0]);
			embed.setFooter({ text: realm });

			if (res.data.stdout.length > 0) {
				embed.addFields(f("Stdout", res.data.stdout.slice(0, 1999)));
			}

			if (res.data.returns.length > 0) {
				embed.addFields(f("Returns", res.data.returns.join("\n")));
			}

			if (res.data.errors.length > 0) {
				embed.addFields(f("Errors", res.data.errors.join("\n")));
			}

			await ctx.followUp({
				embeds: [embed.toJSON()],
			});
		} catch (error) {
			const errMsg = (error as Error)?.message ?? error;
			await ctx.followUp(errMsg);
		}
	},
};
