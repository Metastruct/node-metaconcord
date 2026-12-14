import type { Message } from "discord.js";
import { ok as assert } from "node:assert";
import { hash } from "node:crypto";

import { EnumBase, type EnumType } from "#lib/enum";
import type { DiscordBot } from "../index.ts";
import { Shat } from "./shitposting.ts";

const REACTIONS_DOUBLE_POSTER = ["👎","🤔","🤨","😑","😔","😠","🙄"] as const;

const THRESHOLD_COMBO = 3;
const THRESHOLD_REACT_TO_DOUBLE_POST = 3;
const THRESHOLD_BREAK_THE_COMBO = 4;

assert(THRESHOLD_REACT_TO_DOUBLE_POST >= THRESHOLD_COMBO);
assert(THRESHOLD_BREAK_THE_COMBO >= THRESHOLD_COMBO);

function pickRandom<T>(array: readonly T[]): T {
	return array[Math.trunc(Math.random() * array.length)];
}

function calculateHeat(comboMessageLength: number): number {
	return comboMessageLength / 10;
}

const AMAZEMENT_PREFIXES = [
	["🫨", false],
	["😮", false],
	["WHOA", true],
	["WOW", true],
	["z0mg", true],
] as const;

const PREFIX_SUFFIXES = ["!", ",", ".", "...", " -"] as const;

function comboBreakerReactionText(comboMessageLength: number): string {
	const heat = calculateHeat(comboMessageLength);
	console.log("heat =", heat);

	let prefix = "";

	if (heat >= 5) {
		const [base, supportsSuffix] = pickRandom(AMAZEMENT_PREFIXES);
		prefix = (supportsSuffix ? base + pickRandom(PREFIX_SUFFIXES) : base) + " ";
	}

	const numberOfCs = Math.min(Math.trunc(heat/10 * Math.random() * 6 + 1), 6);
	const numberOfBangs = Math.trunc(Math.min(heat/2, Math.random()*4) + 1);
	const lowercase = heat < 1 || (heat < 5 && numberOfCs < 2 && Math.random() > 0.5);
	const dots = lowercase && (numberOfBangs === 1 || numberOfBangs === 3) && Math.random() > 0.5;
	const message = `${"C-".repeat(numberOfCs-1)}COMBO BREAKER${(dots ? "." : "!").repeat(numberOfBangs)}`;

	return lowercase
		? message.toLowerCase()
		: prefix + message;
}

function randomDoublePostReaction(): string {
	return pickRandom(REACTIONS_DOUBLE_POSTER);
}

const ComboMessageEffect = class extends EnumBase {
	static readonly NONE = Symbol("NONE");
	static readonly INCREMENTED = Symbol("INCREMENTED");
	static readonly DOUBLE_POSTED = Symbol("DOUBLE_POSTED");
	static readonly BROKEN = Symbol("BROKEN");
};
type ComboMessageEffect = EnumType<typeof ComboMessageEffect>;

class Combo {
	readonly #channelId: string;
	#messageHash = String();

	readonly #participants = new Set<string>();
	readonly #doublePosters = new Set<string>();

	constructor(channelId: string) {
		this.#channelId = channelId;
	}

	static #computeMessageHash(message: Message): string {
		return hash("md5", JSON.stringify([
			message.content,
			message.attachments.map(attachment => [
				attachment.name,
				attachment.size,
				attachment.width,
				attachment.height,
				attachment.duration,
			]),
			message.embeds.map(embed => [
				embed.title,
				embed.description,
				embed.footer?.text,
			]),
			message.stickers.map(sticker => sticker.id),
			message.components.map(component => component.id), // this should probably never match
		]));
	}

	#reset(newHash = "") {
		this.#participants.clear();
		this.#doublePosters.clear();
		this.#messageHash = newHash;
	}

	#isActive() {
		return this.length >= THRESHOLD_COMBO;
	}

	/**
	 * Updates the combo state with the given message.
	 * @param message The message.
	 * @returns What this message did to the combo.
	 */
	public onMessage(message: Message): ComboMessageEffect {
		const authorId = message.author.id;
		const wasActive = this.#isActive();
		const wasAlreadyParticipant = this.#participants.has(authorId);
		const newHash = Combo.#computeMessageHash(message);

		if (newHash !== this.#messageHash) {
			this.#reset(newHash);
			this.#participants.add(authorId);

			// Condition for a valid combobreak: combo must be active and the breaking post must be by a new participant.
			if (wasActive && !wasAlreadyParticipant)
				return ComboMessageEffect.BROKEN;
			return ComboMessageEffect.NONE;
		}

		if (wasAlreadyParticipant) {
			this.#doublePosters.add(authorId);
			return wasActive ? ComboMessageEffect.DOUBLE_POSTED : ComboMessageEffect.NONE;
		}

		this.#participants.add(authorId);
		return wasActive ? ComboMessageEffect.INCREMENTED : ComboMessageEffect.NONE;
	}

	public break() {
		this.#reset();
	}

	public get channelId() {
		return this.#channelId;
	}

	public get length() {
		return this.#participants.size;
	}

	public toJSON() {
		return {
			channelId: this.#channelId,
			messageHash: this.#messageHash,
			isActive: this.#isActive(),
			participants: Array.from(this.#participants),
			doublePosters: Array.from(this.#doublePosters),
		};
	}

	public toString() {
		return `Combo${JSON.stringify(this)}`;
	}
}

class ComboManager {
	readonly #combos = new Map<string, Combo>();

	/**
	 * Updates the channel's combo state with the given message.
	 * @param message The message.
	 * @returns The combo and what this message did to the combo.
	 */
	public onMessage(message: Message): {combo: Combo, effect: ComboMessageEffect} {
		const channelId = message.channelId;
		const combo = this.#combos.getOrInsertComputed(channelId, () => new Combo(channelId));
		return { combo, effect: combo.onMessage(message) };
	}

	public toJSON() {
		return {
			combos: this.#combos.values().map(combo => combo.toString()).toArray(),
		};
	}

	public toString() {
		return `ComboManager${JSON.stringify(this)}`;
	}
}

export default function ComboBreakerLoader(bot: DiscordBot): void {
	const comboManager = new ComboManager();

	bot.discord.on("messageCreate", async msg => {
		if (msg.author.id === bot.discord.user?.id)
			return;

		const {combo, effect} = comboManager.onMessage(msg);

		switch (effect) {
			case ComboMessageEffect.INCREMENTED:
				if (combo.length >= THRESHOLD_BREAK_THE_COMBO) {
					combo.break();
					const shitpost = await Shat({msg: msg.content});
					if (shitpost)
						msg.channel.send(shitpost);
				}
				break;
			case ComboMessageEffect.DOUBLE_POSTED:
				if (combo.length >= THRESHOLD_REACT_TO_DOUBLE_POST)
					msg.react(randomDoublePostReaction());
				break;
			case ComboMessageEffect.BROKEN:
				msg.reply(comboBreakerReactionText(msg.content.length));
				break;
			case ComboMessageEffect.NONE:
				// Do Nothing.
		}
	});
}
