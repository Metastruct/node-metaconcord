import { type PathLike, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import type { GraphQlQueryResponseData } from "@octokit/graphql";
import axios from "axios";
import request, { gql } from "graphql-request";

import { baseLogger } from "#lib/logger";
import pkg from "./package.json" with { type: "json" };

import apikeys from "#config/apikeys.json" with { type: "json" };
import webappconfig from "#config/webapp.json" with { type: "json" };

export const PROJECT_ROOT_PATH = path.dirname(fileURLToPath(import.meta.url));

export const { name: APP_NAME, version: APP_VERSION } = pkg;

export const sleep = (ms: number): Promise<unknown> =>
	new Promise(resolve => setTimeout(resolve, ms));

export const localeCompare = (a: string, b: string) => a.localeCompare(b);

export const clamp = (number: number, minimum: number, maximum: number): number => {
	if (minimum > maximum) {
		throw new RangeError("`minimum` should be lower than `maximum`");
	}
	return Math.min(Math.max(number, minimum), maximum);
};

export type WithRequired<T, K extends keyof T> = T & Required<Pick<T, K>>;

/**
 * Returns a predicate factory for a type guard that preserves the original input object type
 * but narrows it down to {@link TValue | the specified type} at {@link TKey | the given key}.
 * Call the factory with a predicate that receives the full inferred object type and
 * returns a boolean validating that the selected property has the asserted type.
 */
export function AssertType<TKey extends PropertyKey, TValue>() {
	return function<TObject extends Record<TKey, unknown>>(
		predicate: (object: TObject) => boolean
	): (object: TObject) => object is TObject & Record<TKey, TValue> {
		return (object): object is TObject & Record<TKey, TValue> =>
			predicate(object);
	};
}

export type ValueOf<T> = T[keyof T];

export function hasOwnKey<T extends object>(
	obj: T,
	key: PropertyKey,
): key is keyof T {
	return Object.hasOwn(obj, key);
}

export function valuesOf<T extends object>(obj: T): Array<T extends unknown ? T[keyof T] : never> {
	return Object.values(obj);
}

type Entry<T> = {
	// `Required<T>[K]` here instead of `T[K]` requires `exactOptionalPropertyTypes: true`.
	[K in keyof T]-?: [K, T[K]];
}[keyof T];

export function entriesOf<T extends object>(obj: T): Array<Entry<T>> {
	return Object.entries(obj) as Array<Entry<T>>;
}

const LUA_ESCAPES: Record<string, string> = {
	"\\": "\\\\",
	'"': '\\"',
	"\n": "\\n",
	"\r": "\\r",
	"\t": "\\t",
};

export function errToMessage(err: unknown) {
	return err instanceof Error ? err.message : String(err);
}

// replaces bigints so it can be used with Kysley
export const jsonKysleify = (value: unknown, space?: number): string =>
	JSON.stringify(
		value,
		(_key, replaced: unknown) => (typeof replaced === "bigint" ? replaced.toString() : replaced),
		space
	);

export const stripPrefix = (value: string, prefix: string) =>
	value.startsWith(prefix) ? value.slice(prefix.length) : value;

// built from a string literal so no raw control bytes end up in this file
// eslint-disable-next-line no-control-regex -- escaping control bytes is the point
const LUA_UNSAFE = new RegExp('[\\\\"\\u0000-\\u001f\\u007f]', "g");

/**
 * Quotes a string as a Lua short-string literal, safe to interpolate into generated source.
 * Control bytes become 3 digit decimal escapes so a following digit cannot extend them.
 * Bytes above 0x7f pass through, gmod's Lua strings are byte arrays not unicode.
 */
export const luaString = (value: string): string =>
	`"${value.replaceAll(
		LUA_UNSAFE,
		// eslint-disable-next-line unicorn/prefer-code-point
		c => LUA_ESCAPES[c] ?? `\\${c.charCodeAt(0).toString().padStart(3, "0")}`
	)}"`;

export const luaStringOrNil = (value?: string | null): string =>
	value === undefined || value === null ? "nil" : luaString(value);

const DURATION_UNITS = {
	y: 31_556_926,
	mo: 2_628_000,
	w: 604_800,
	d: 86_400,
	h: 3600,
	m: 60,
	s: 1,
};

/** Parses "1y2mo3w" style durations to seconds. Returns 0 when nothing matched. */
export const parseDuration = (input: string): number => {
	let len = 0;
	for (const match of input
		.trim()
		.toLowerCase()
		.replaceAll(/\s+/g, "")
		.matchAll(/(\d+)(y|mo|w|d|h|m|s)/g)) {
		const amount = Math.trunc(Number(match[1]));
		const unit = match[2] as keyof typeof DURATION_UNITS;
		if (!Number.isNaN(amount) && amount > 0) len += amount * DURATION_UNITS[unit];
	}
	return len;
};

export type DateTimeIsh = Date | Temporal.Instant | Temporal.ZonedDateTime;

const dateToZonedDateTime = (date: Date, timeZone: string) =>
	Temporal.Instant
		.fromEpochMilliseconds(date.getTime())
		.toZonedDateTimeISO(timeZone);

export const dateTimeIshToZonedDateTime = (time: DateTimeIsh, timeZone = Temporal.Now.timeZoneId()): Temporal.ZonedDateTime => {
	if (time instanceof Date) return dateToZonedDateTime(time, timeZone);
	if (time instanceof Temporal.Instant) return time.toZonedDateTimeISO(Temporal.Now.timeZoneId());
	return time;
};

export const dateTimeNow = () => Temporal.Now.zonedDateTimeISO();

export const normalizeDuration = (duration: Temporal.Duration): Temporal.Duration =>
	duration.round({ largestUnit: "year", relativeTo: Temporal.Now.plainDateISO() });

const dateTimeIshToEpochSeconds = (date: DateTimeIsh) =>
	Math.trunc((date instanceof Date ? date.getTime() : date.epochMilliseconds) / 1000);

export const formatDiscordRelativeTimestampSeconds = (seconds: number) => `<t:${Math.trunc(seconds)}:R>`;

export const formatDiscordRelativeTimestamp = (date: DateTimeIsh): string =>
	`<t:${dateTimeIshToEpochSeconds(date)}:R>`;


export const formatDiscordAbsoluteTimestamp = (date: DateTimeIsh): string =>
	`<t:${dateTimeIshToEpochSeconds(date)}>`;

export const f = (
	name: string,
	value: string,
	inline?: boolean
): Array<{ name: string; value: string; inline: boolean }> => [
	{
		name,
		value,
		inline: !!inline,
	},
];

export const exists = async (path: PathLike): Promise<boolean> =>
	fs
		.access(path)
		.then(() => true)
		.catch(() => false);

export const getStackLines = (input: string, linestart: number, lineend?: number): string => {
	const lines = input.split(/\r?\n/).map(str => " ".repeat(3) + str);
	const line = clamp(linestart, 0, lines.length) - 1;
	const replace = lines
		.slice(line, lineend ?? line + 1)
		.map(line => ">>" + line.slice(2) + " <<");
	lines.splice(line, lineend ? lineend - linestart : 1, ...replace);
	return lines
		.slice(clamp(line - 10 / 2, 0, lines.length), clamp(line + 10 / 2, 0, lines.length))
		.join("\n");
};

export const AddonURIs: Readonly<Record<string, string>> = {
	advdupe2: "https://github.com/wiremod/advdupe2/blob/master/",
	aowl: "https://gitlab.com/metastruct/internal/aowl/-/blob/master/",
	arcana: "https://github.com/Metastruct/Arcana/blob/master/",
	cfw: "https://github.com/Metastruct/CFW/blob/main/",
	easychat: "https://github.com/Earu/EasyChat/blob/master/",
	epoe: "https://github.com/Metastruct/EPOE/blob/master/",
	fast_addons: "https://gitlab.com/metastruct/internal/fast_addons/-/blob/master/",
	gcompute: "https://github.com/Metastruct/gcompute/blob/master/",
	luadev: "https://github.com/Metastruct/luadev/blob/master/",
	metaconcord: "https://github.com/metastruct/gmod-metaconcord/blob/master/",
	metastruct: "https://gitlab.com/metastruct/internal/metastruct/-/blob/master/",
	metaworks: "https://gitlab.com/metastruct/metaworks/MetaWorks/-/blob/master/",
	mining: "https://github.com/Metastruct/mining/blob/master",
	mta: "https://gitlab.com/metastruct/mta_projects/mta/-/blob/master/",
	mta_gamemode: "https://gitlab.com/metastruct/mta_projects/mta_gm/-/blob/master/",
	"neo-chatsounds": "https://github.com/Earu/neo-chatsounds/blob/main/",
	pac3: "https://github.com/CapsAdmin/pac3/blob/develop/",
	sandbox_modded: "https://gitlab.com/metastruct/internal/qbox/-/blob/master/",
	swcs: "https://gitlab.com/cynhole/swcs/-/blob/master/",
	vrmod: "https://github.com/Metastruct/vrmod/blob/main/",
	wire: "https://github.com/Metastruct/wire/blob/master/",
};

const LOOKUP_PATH = webappconfig.lookupPath;
export const GMOD_PATH_MATCH =
	/^(?<path>(?:lua|gamemodes)\/(?<addon>[-_.A-Za-z0-9]+?|)?(?:\/.*)?\/(?<filename>[-_.A-Za-z0-9]+)\.(?<ext>[a-z]*))?(?::-?(?<linenos>\d+)-?(?<linenoe>\d+)?)?$/g;

export const getAsBase64 = async (url: string): Promise<string | null> => {
	if (!url.match(/^https?:\/\/.+/)) return null;
	try {
		const res = await axios.get(url, { responseType: "arraybuffer" });

		const contentType = res.headers["content-type"] || "image/png";
		const base64 = Buffer.from(res.data, "binary").toString("base64");

		return `data:${contentType};base64,${base64}`;
	} catch {
		return null;
	}
};

interface GitlabResponse {
	project: {
		repository: {
			blobs: {
				nodes: [{ rawTextBlob: string }] | [];
			};
		};
	};
}

export const matchGmodPath = (path: PathLike) => {
	const [, fpath, addon, filename, ext, linenos, linenoe] =
		new RegExp(GMOD_PATH_MATCH).exec(path.toString()) || [];
	return { fpath, addon, filename, ext, linenos, linenoe };
};

export const getOrFetchGmodFile = async (path: PathLike | undefined) => {
	if (path === undefined) return;
	const gpath = matchGmodPath(path);
	const fullpath = LOOKUP_PATH + gpath.fpath;

	if (await exists(fullpath)) {
		const path = await fs.realpath(fullpath);
		if (!path.startsWith(LOOKUP_PATH)) return;
		const file = await fs.readFile(fullpath, "utf8");
		return gpath.linenos
			? getStackLines(
				file,
				Number(gpath.linenos),
				gpath.linenoe ? Number(gpath.linenoe) : undefined
			)
			: file;
	}

	const url: string | undefined = gpath.addon ? AddonURIs[gpath.addon] : undefined;

	if (!url)
		return;

	const provider = url.match(/([^./]+)\.com/);
	if (!provider) return;
	const isGithub = provider[1] === "github";
	const gitlabEndpoint = "https://gitlab.com/api/graphql";
	const repo = gpath.addon;
	const owner = url.match(/\.com\/(.+?)\//)?.[1];
	const branch = url.split("/").at(-2);

	if (!owner) return;
	let filecontent: string | undefined;
	try {
		if (isGithub) {
			const github = globalThis.MetaConcord.container.getService("Github");
			const data: GraphQlQueryResponseData = await github.octokit.graphql(
				`query text($owner: String!, $repo: String!) {
							repository(owner: $owner, name: $repo) {
								object(expression: "${branch ?? "HEAD"}:${gpath.fpath}") {
									... on Blob {
										text
									}
								}
							}
						}`,
				{ owner, repo }
			);
			if (data.repository?.object?.text) {
				filecontent = data.repository.object.text;
			} else {
				baseLogger.warn(
					{ data, context: { path, url } },
					"unexpected Github GraphQL response"
				);
			}
		} else {
			const query = gql`{
		project(fullPath:"${url.match(/\.com\/(.+?)\/-/)?.[1]}") {
			repository {
				blobs(paths:"${gpath.fpath}"){
					nodes{rawTextBlob}
				}
			}
		}
	}
`;
			const data = await request<GitlabResponse>(
				gitlabEndpoint,
				query,
				{},
				{
					authorization: `Bearer ${apikeys.gitlab}`,
				}
			);
			if (data.project.repository.blobs.nodes[0]?.rawTextBlob) {
				filecontent = data.project.repository.blobs.nodes[0].rawTextBlob;
			} else {
				baseLogger.info({ path, url }, "missing file from Gitlab repo");
			}
		}
	} catch (error) {
		baseLogger.error(
			{ err: error, context: { path, gmod: gpath.fpath, owner, repo, url } },
			"GraphQL request failed"
		);
		return;
	}

	if (filecontent)
		filecontent = getStackLines(
			filecontent,
			Number(gpath.linenos),
			gpath.linenoe ? Number(gpath.linenoe) : undefined
		);
	return filecontent;
};

export const makeSpeechBubble = async (
	link: string,
	flip?: boolean,
	fillcolor?: string,
	strokecolor: string = "rgba(0, 0, 0, 0)",
	linewidth: number = 4
): Promise<Buffer> => {
	const image = await loadImage(link);
	const canvas = createCanvas(image.width, image.height);
	const ctx = canvas.getContext("2d");
	const w = canvas.width;
	const h = canvas.height;

	ctx.globalCompositeOperation = "source-over";
	ctx.drawImage(image, 0, 0);

	if (flip) {
		ctx.translate(w, 0);
		ctx.scale(-1, 1);
	}
	ctx.globalCompositeOperation = fillcolor ? "source-over" : "destination-out";
	ctx.beginPath();
	ctx.moveTo(0, 0);
	ctx.quadraticCurveTo(0, 0.1 * h, 0.6 * w, 0.1 * h);
	ctx.quadraticCurveTo(0.6 * w, 0.15 * h, 0.5 * w, 0.2 * h);
	ctx.quadraticCurveTo(0.75 * w, 0.2 * h, 0.75 * w, 0.1 * h);
	ctx.quadraticCurveTo(w, 0.1 * h, w, 0);
	if (fillcolor) ctx.fillStyle = fillcolor;
	ctx.fill();

	ctx.globalCompositeOperation = "source-over";
	ctx.beginPath();
	ctx.moveTo(0, 0);
	ctx.quadraticCurveTo(0, 0.1 * h, 0.6 * w, 0.1 * h);
	ctx.quadraticCurveTo(0.6 * w, 0.15 * h, 0.5 * w, 0.2 * h);
	ctx.quadraticCurveTo(0.75 * w, 0.2 * h, 0.75 * w, 0.1 * h);
	ctx.quadraticCurveTo(w, 0.1 * h, w, 0);
	ctx.strokeStyle = strokecolor;
	ctx.lineWidth = linewidth;
	ctx.stroke();

	return canvas.encode("png");
};

type SteamGroupCache = { members?: Set<string>; fetchedAt: number; refresh?: Promise<void> };
const steamGroups = new Map<string, SteamGroupCache>();
// a little under the hourly role sweep in services/Accounts, so every sweep sees fresh groups
const STEAM_GROUP_TTL = 50 * 60 * 1000;
// Steam answers 429 quickly, so a failed refresh is not retried before this
const STEAM_GROUP_RETRY = 5 * 60 * 1000;

const refreshSteamGroup = async (groupId: string, cache: SteamGroupCache): Promise<void> => {
	cache.fetchedAt = Date.now();
	const res = await axios.get<string>(
		`https://steamcommunity.com/gid/${groupId}/memberslistxml?xml=1`,
		{
			headers: {
				"User-Agent":
					"Mozilla/5.0 (compatible; node-metaconcord/1.0; +https://metastruct.net)",
			},
		}
	);
	cache.members = new Set(
		res.data.matchAll(/<steamID64>(\d+)<\/steamID64>/g).map(m => m[1]).filter(m => typeof m === "string")
	);
};

/** Membership of a public Steam group, by group id64, cached for an hour. */
export const isSteamGroupMember = async (groupId: string, steamId64: string): Promise<boolean> => {
	let cache = steamGroups.get(groupId);
	if (!cache) {
		cache = { fetchedAt: 0 };
		steamGroups.set(groupId, cache);
	}
	const age = Date.now() - cache.fetchedAt;
	const stale = age > (cache.members ? STEAM_GROUP_TTL : STEAM_GROUP_RETRY);
	if (stale) {
		const c = cache;
		c.refresh ??= refreshSteamGroup(groupId, c).finally(() => {
			c.refresh = undefined;
		});
		await c.refresh.catch(error => {
			baseLogger.error(error, `failed refreshing steam group ${groupId}`);
		});
	}
	return !!cache.members?.has(steamId64);
};
