import axios from "axios";
import * as Discord from "discord.js";

import { EphemeralResponse, type SlashCommand } from "#/extensions/discord.ts";
import { logger } from "#lib/logger";

import DiscordConfig from "#config/discord.json" with { type: "json" };

const log = logger(import.meta);

const ROLE_IDENTIFIER = DiscordConfig.bot.roleIdentifier;
const IMG_TYPES = ["image/png", "image/gif", "image/jpeg"];

// custom ids of the settings modal and the /role menu buttons
const SETTINGS_MODAL_ID = "role_settings_modal";
const EDIT_SETTINGS_BUTTON = "role_edit_settings";
const HOLOGRAPHIC_BUTTON = "role_holographic";
const REMOVE_GRADIENT_BUTTON = "role_remove_gradient";
const REMOVE_ICON_BUTTON = "role_remove_icon";
const REMOVE_ROLE_BUTTON = "role_remove_role";

// component ids inside the settings modal
const ROLE_NAME_FIELD = "role_name";
const PRIMARY_COLOR_FIELD = "role_primary_color";
const SECONDARY_COLOR_FIELD = "role_secondary_color";
const ICON_TEXT_FIELD = "role_emoji_or_url";
const ICON_FILE_FIELD = "role_icon_file";

// for some reason holographic is the only preset with a third colour option and it's static
const HOLOGRAPHIC_COLORS: Discord.RoleColorsResolvable = {
	primaryColor: 11_127_295,
	secondaryColor: 16_759_788,
	tertiaryColor: 16_761_760,
};

const NO_ROLE_RESPONSE = "You don't have a custom role yet! Get one with `/role`.";

const UNICODE_EMOJI_REGEX =
	/^(?:\p{RI}\p{RI}|\p{Extended_Pictographic}(?:\u{FE0F})?|\p{Emoji_Modifier_Base}\p{Emoji_Modifier})(?:\u{200D}(?:\p{RI}\p{RI}|\p{Extended_Pictographic}(?:\u{FE0F})?|\p{Emoji_Modifier_Base}\p{Emoji_Modifier}))*$/u;
const CUSTOM_EMOJI_REGEX = /<?(a)?:?(\w{2,32}):(\d{17,19})>?$/;
const IMAGE_URL_REGEX = /(https?:\/\/.*\.(?:png|jpg))/;

function hasEnhancedRoleColors(guild: Discord.Guild): boolean {
	return guild.features.includes("ENHANCED_ROLE_COLORS");
}

function canSetRoleIcon(guild: Discord.Guild): boolean {
	const premiumTier = guild.premiumTier;
	return !premiumTier || premiumTier >= Discord.GuildPremiumTier.Tier2;
}

function buildRoleName(name: string): string {
	const trimmed = name.trim();
	return trimmed.at(0) + ROLE_IDENTIFIER + trimmed.slice(1);
}

function stripRoleIdentifier(name: string): string {
	return name.charAt(1) === ROLE_IDENTIFIER ? name.slice(0, 1) + name.slice(2) : name;
}

function oldColorsInfo(role: Discord.Role): string {
	return `here is your old role color if you want to change back: Primary: \`${role.hexColor}\`${role.colors.secondaryColor ? ` Secondary: #${role.colors.secondaryColor.toString(16).padStart(6, "0")}` : ""}${role.colors.tertiaryColor ? ` Tertiary: #${role.colors.tertiaryColor.toString(16).padStart(6, "0")}` : ""}`;
}

// the secondary picker is optional: when it stays unset we keep whatever gradient the role
// already has, so editing the name or primary color alone never touches a gradient.
// the holographic tertiary colour is kept as long as the gradient itself is unchanged.
function colorsFor(
	existing: Discord.Role | undefined,
	primary: number,
	secondary: number | null
): Discord.RoleColorsResolvable {
	if (secondary !== null) {
		const colors: Discord.RoleColorsResolvable = { primaryColor: primary, secondaryColor: secondary };
		if (existing && existing.colors.tertiaryColor !== null && secondary === existing.colors.secondaryColor) {
			colors.tertiaryColor = existing.colors.tertiaryColor ?? undefined;
		}
		return colors;
	}
	if (existing && existing.colors.secondaryColor !== null) {
		return {
			primaryColor: primary,
			secondaryColor: existing.colors.secondaryColor,
			tertiaryColor: existing.colors.tertiaryColor ?? undefined,
		};
	}
	return { primaryColor: primary };
}

function readColorPicker(ctx: Discord.ModalSubmitInteraction, customId: string): number | null {
	const field = ctx.fields.fields.get(customId) as { value?: number | null } | undefined;
	return field?.value ?? null;
}

function buildSettingsModal(ctx: Discord.ButtonInteraction): Discord.APIModalInteractionResponseCallbackData {
	const role = (ctx.member as Discord.GuildMember).getCustomRole;
	const secondaryDefault = role?.colors.secondaryColor ?? undefined;

	const components: Discord.APIModalInteractionResponseCallbackComponent[] = [
		{
			type: Discord.ComponentType.Label,
			label: "Role name",
			component: {
				type: Discord.ComponentType.TextInput,
				custom_id: ROLE_NAME_FIELD,
				style: Discord.TextInputStyle.Short,
				min_length: 1,
				max_length: 100,
				value: role ? stripRoleIdentifier(role.name) : ctx.user.globalName ?? ctx.user.username,
				required: true,
			},
		},
		{
			type: Discord.ComponentType.Label,
			label: "Primary color",
			component: {
				type: Discord.ComponentType.ColorPicker,
				custom_id: PRIMARY_COLOR_FIELD,
				required: true,
				default: role?.colors.primaryColor ?? Math.floor(Math.random() * 0x1_00_00_00),
			},
		},
	];

	if (ctx.guild && hasEnhancedRoleColors(ctx.guild)) {
		components.push({
			type: Discord.ComponentType.Label,
			label: "Secondary color",
			description: "Optional — adds a gradient to your role color",
			component: {
				type: Discord.ComponentType.ColorPicker,
				custom_id: SECONDARY_COLOR_FIELD,
				required: false,
				default: secondaryDefault,
			},
		});
	}

	components.push(
		{
			type: Discord.ComponentType.Label,
			label: "Emoji or image URL",
			description: "Optional — a unicode emoji, custom emote, or direct image link",
			component: {
				type: Discord.ComponentType.TextInput,
				custom_id: ICON_TEXT_FIELD,
				style: Discord.TextInputStyle.Short,
				max_length: 300,
				required: false,
			},
		},
		{
			type: Discord.ComponentType.Label,
			label: "Icon file",
			description: "Optional — upload a png, gif, or jpeg",
			component: {
				type: Discord.ComponentType.FileUpload,
				custom_id: ICON_FILE_FIELD,
				max_values: 1,
				required: false,
			},
		}
	);

	return {
		custom_id: SETTINGS_MODAL_ID,
		title: "Custom role settings",
		components,
	};
}

// applies whichever icon input was provided: uploaded file > image URL > emoji.
// problems are collected as notes instead of aborting, so the rest of the settings still apply.
async function applyRoleIcon(
	ctx: Discord.ModalSubmitInteraction,
	guild: Discord.Guild,
	role: Discord.Role,
	notes: string[]
): Promise<void> {
	const text = ctx.fields.getTextInputValue(ICON_TEXT_FIELD) ?? "";
	const uploads = ctx.fields.getUploadedFiles(ICON_FILE_FIELD, false);

	if (!text.trim() && !uploads?.size) return;

	if (!canSetRoleIcon(guild)) {
		notes.push("⚠️ Role icons need Server Boost Level 2, so the icon wasn't changed.");
		return;
	}

	const upload = uploads?.first();
	if (upload) {
		if (!upload.contentType || !IMG_TYPES.includes(upload.contentType)) {
			notes.push(
				`⚠️ invalid image type \`${upload.contentType}\`\nOnly \`${IMG_TYPES.join(", ")}\` are supported, sorry.`
			);
			return;
		}
		const data = await axios
			.get(upload.url, { responseType: "arraybuffer" })
			.then(response => Buffer.from(response.data));
		await role.setIcon(data);
		return;
	}

	const url = text.trim().match(IMAGE_URL_REGEX)?.[0];
	if (url) {
		try {
			const head = await axios.head(url);
			const type = head.headers["content-type"]?.toString();
			if (!type || !IMG_TYPES.includes(type)) {
				notes.push(
					`⚠️ invalid image type \`${type}\`\nOnly \`${IMG_TYPES.join(", ")}\` are supported, sorry.`
				);
				return;
			}
			const data = await axios
				.get(url, { responseType: "arraybuffer" })
				.then(response => Buffer.from(response.data));
			await role.setIcon(data);
			return;
		} catch {
			notes.push(
				`⚠️ could not set role icon :( ${url.includes("imgur") ? "Imgur is known to have issues" : ""}`
			);
			return;
		}
	}

	const emoji = text.trim();
	const unicode = emoji.match(UNICODE_EMOJI_REGEX);
	if (unicode) {
		await role.setUnicodeEmoji(unicode[0]);
		return;
	}

	const custom = emoji.match(CUSTOM_EMOJI_REGEX);
	if (custom) {
		const cached = ctx.client.emojis.resolve(custom[3])?.url;
		let icon: string | Buffer;
		if (cached) {
			icon = cached;
		} else {
			try {
				icon = await axios
					.get(`https://cdn.discordapp.com/emojis/${custom[3]}.png`, {
						responseType: "arraybuffer",
					})
					.then(response => Buffer.from(response.data));
			} catch (error) {
				notes.push(`⚠️ couldn't get your emote for some reason 🤷‍♂️\n${error}`);
				return;
			}
		}
		await role.setIcon(icon);
		return;
	}

	notes.push(`⚠️ "${emoji}" doesn't seem to be a valid emoji or image URL 🤔`);
}

async function handleSettingsSubmit(ctx: Discord.ModalSubmitInteraction): Promise<void> {
	await ctx.deferReply({ flags: Discord.MessageFlags.Ephemeral });

	const guild = ctx.guild;
	if (!guild) {
		await ctx.followUp(EphemeralResponse("Not in a guild"));
		return;
	}

	const member = ctx.member as Discord.GuildMember;
	const existingRole = member.getCustomRole;
	const notes: string[] = [];

	try {
		const nameInput = ctx.fields.getTextInputValue(ROLE_NAME_FIELD) ?? "";
		if (!nameInput.trim()) {
			await ctx.followUp(EphemeralResponse("Role name can't be empty"));
			return;
		}
		const roleName = buildRoleName(nameInput);
		const primary =
			readColorPicker(ctx, PRIMARY_COLOR_FIELD) ??
			existingRole?.colors.primaryColor ??
			Math.floor(Math.random() * 0x1_00_00_00);
		const secondary = readColorPicker(ctx, SECONDARY_COLOR_FIELD);

		let targetRole: Discord.Role;
		if (existingRole && existingRole.name === roleName) {
			targetRole = existingRole;
			await targetRole.setColors(
				colorsFor(existingRole, primary, secondary),
				"Updated role colors via command"
			);
		} else {
			// if we have another existing role, remove it instead of renaming to prevent hijacking
			if (existingRole) {
				await member.roles.remove(existingRole);
				if (existingRole.members.size === 0) {
					await existingRole.delete("role name changed, deleting old empty role");
				}
			}

			const boosterRole = await guild.roles.fetch(DiscordConfig.roles.serverbooster);
			targetRole = await guild.roles.create({
				reason: "Added role via command",
				name: roleName,
				colors: colorsFor(undefined, primary, secondary),
				position: boosterRole ? boosterRole.position + 1 : 2,
			});
			await member.roles.add(targetRole);
		}

		await applyRoleIcon(ctx, guild, targetRole, notes);

		let response = "👍";
		if (existingRole) response += `\n${oldColorsInfo(existingRole)}`;
		if (notes.length > 0) response += `\n${notes.join("\n")}`;
		await ctx.followUp(EphemeralResponse(response));
	} catch (error) {
		log.error(error);
		await ctx.followUp(EphemeralResponse("Something went wrong updating your role :("));
	}
}

async function handleRoleButton(ctx: Discord.ButtonInteraction): Promise<void> {
	const role = (ctx.member as Discord.GuildMember).getCustomRole;

	try {
		switch (ctx.customId) {
			case EDIT_SETTINGS_BUTTON: {
				await ctx.showModal(buildSettingsModal(ctx));
				return;
			}
			case HOLOGRAPHIC_BUTTON: {
				if (!ctx.guild || !hasEnhancedRoleColors(ctx.guild)) {
					await ctx.reply(EphemeralResponse("Sorry we need enhanced role colors to use this feature..."));
					return;
				}
				if (!role) {
					await ctx.reply(EphemeralResponse(NO_ROLE_RESPONSE));
					return;
				}
				await role.setColors(HOLOGRAPHIC_COLORS, "Set holographic via command");
				await ctx.reply(EphemeralResponse(`👍\n${oldColorsInfo(role)}`));
				return;
			}
			case REMOVE_GRADIENT_BUTTON: {
				if (!ctx.guild || !hasEnhancedRoleColors(ctx.guild)) {
					await ctx.reply(EphemeralResponse("Sorry we need enhanced role colors to use this feature..."));
					return;
				}
				if (!role) {
					await ctx.reply(EphemeralResponse(NO_ROLE_RESPONSE));
					return;
				}
				await role.setColors({ primaryColor: role.colors.primaryColor }, "Removed gradient via command");
				await ctx.reply(EphemeralResponse(`👍\n${oldColorsInfo(role)}`));
				return;
			}
			case REMOVE_ICON_BUTTON: {
				if (!role) {
					await ctx.reply(EphemeralResponse(NO_ROLE_RESPONSE));
					return;
				}
				if (!role.icon && !role.unicodeEmoji) {
					await ctx.reply(EphemeralResponse("You don't have an icon set!"));
					return;
				}
				await role.setIcon("");
				await role.setUnicodeEmoji("");
				await ctx.reply(EphemeralResponse("👍"));
				return;
			}
			case REMOVE_ROLE_BUTTON: {
				if (role) {
					await (ctx.member as Discord.GuildMember).roles.remove(role, "Removed role via command");
					if (role.members.size === 0) {
						await role.delete("Role has no members anymore");
					}
					await ctx.reply(EphemeralResponse("👍"));
				} else {
					await ctx.reply(EphemeralResponse("You don't have a custom role..."));
				}
				return;
			}
		}
	} catch (error) {
		log.error(error);
		if (!ctx.replied && !ctx.deferred) {
			await ctx.reply(EphemeralResponse("Something went wrong :("));
		}
	}
}

function buildMenuButtons(ctx: Discord.ChatInputCommandInteraction): Discord.ActionRowBuilder<Discord.ButtonBuilder> {
	const role = (ctx.member as Discord.GuildMember).getCustomRole;

	const row = new Discord.ActionRowBuilder<Discord.ButtonBuilder>().addComponents(
		new Discord.ButtonBuilder()
			.setCustomId(EDIT_SETTINGS_BUTTON)
			.setLabel("Edit settings")
			.setEmoji("✏️")
			.setStyle(Discord.ButtonStyle.Primary)
	);

	if (role) {
		if (ctx.guild && hasEnhancedRoleColors(ctx.guild)) {
			row.addComponents(
				new Discord.ButtonBuilder()
					.setCustomId(HOLOGRAPHIC_BUTTON)
					.setLabel("Holographic")
					.setEmoji("✨")
					.setStyle(Discord.ButtonStyle.Secondary),
				new Discord.ButtonBuilder()
					.setCustomId(REMOVE_GRADIENT_BUTTON)
					.setLabel("Remove gradient")
					.setEmoji("🌈")
					.setStyle(Discord.ButtonStyle.Secondary)
			);
		}
		if (role.icon || role.unicodeEmoji) {
			row.addComponents(
				new Discord.ButtonBuilder()
					.setCustomId(REMOVE_ICON_BUTTON)
					.setLabel("Remove icon")
					.setEmoji("🖼️")
					.setStyle(Discord.ButtonStyle.Secondary)
			);
		}
		row.addComponents(
			new Discord.ButtonBuilder()
				.setCustomId(REMOVE_ROLE_BUTTON)
				.setLabel("Remove role")
				.setEmoji("🗑️")
				.setStyle(Discord.ButtonStyle.Danger)
		);
	}

	return row;
}

export const SlashRoleCommand: SlashCommand = {
	options: {
		name: "role",
		description: "Manage your custom role: name, color, icon.",
	},
	execute: async ctx => {
		if (!ctx.guild) {
			await ctx.reply(EphemeralResponse("Not in a guild"));
			return;
		}

		const role = (ctx.member as Discord.GuildMember).getCustomRole;
		const content = role
			? "Manage your custom role:"
			: "You don't have a custom role yet! Create one below:";

		await ctx.reply({
			content,
			flags: Discord.MessageFlags.Ephemeral,
			components: [buildMenuButtons(ctx)],
		});
	},
	initialize: async bot => {
		bot.discord.on("guildMemberRemove", async member => {
			const role = member.getCustomRole;
			if (role) role.delete("User left the Guild...");
		});
		bot.discord.on("roleUpdate", oldRole => {
			if (
				oldRole.isCustomRole &&
				oldRole.members.size === 0 &&
				Date.now() - oldRole.createdTimestamp > 3600 * 60 // to prevent instant deletion when creating it, maybe there is a better way?
			)
				oldRole.delete("Role is empty...");
		});
		bot.discord.on("interactionCreate", async interaction => {
			if (interaction.isButton()) {
				if (!interaction.customId.startsWith("role_")) return;
				await handleRoleButton(interaction);
				return;
			}
			if (interaction.isModalSubmit()) {
				if (interaction.customId !== SETTINGS_MODAL_ID) return;
				await handleSettingsSubmit(interaction);
			}
		});
	},
};
