import mqtt from "mqtt";
import { EventEmitter } from "node:events";

import { logger } from "#lib/logger";

const log = logger(import.meta);

/** Seconds a restarted server has to send its users again before the old ones are dropped. */
const STALE_GRACE = 8;
const MAX_SAY = 4000;
const MAX_NAME = 128;

export type CrosschatConfig = {
	serverId: number;
	/** the servers we listen and talk to, 0 is the webchat */
	peers: number[];
	topicPrefix?: string;
	mqtt: { server: string; port?: number; username?: string; password?: string; clientId?: string };
};

/** A user of another server. */
export type RemoteUser = { id: number; name: string; steamId64: string };

/** A user of ours. `extra` is stored next to the known fields and handed to the game client as is. */
export type LocalUser = {
	id: number;
	name: string;
	steamId64?: string;
	team: number;
	extra: Record<string, string | number | boolean>;
};

export type CrosschatEvents = {
	say: [server: number, user: RemoteUser, text: string];
};

type Peer = {
	id: number;
	online: boolean;
	/** it said that it talks to us, an older version or another config would ignore us */
	knowsUs: boolean;
	started: number;
	users: Map<number, RemoteUser>;
	stale: Set<number>;
	pruneTimer?: NodeJS.Timeout;
};

const clean = (value: unknown, max: number): string =>
	typeof value === "string" || typeof value === "number"
		// eslint-disable-next-line no-control-regex
		? String(value).replaceAll(/[\u{0}-\u{8}\u{B}-\u{1F}\u{7F}]/gu, "").slice(0, max)
		: "";

const toUid = (value: unknown): number | undefined => {
	const uid = typeof value === "string" || typeof value === "number" ? Number(value) : -1;
	return Number.isSafeInteger(uid) && uid >= 0 && uid <= 0xFF_FF_FF_FF ? uid : undefined;
};

const decode = (payload: Buffer): Record<string, unknown> | undefined => {
	try {
		const data: unknown = JSON.parse(payload.toString("utf8"));
		if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
	} catch { /* not ours to fix */ }
	return undefined;
};

/**
 * One server on the crosschat network, see the crosschat_mqtt repository for the protocol:
 *
 * - `state/<id>/status` (retained) `{"started": <unix time>}`, 0 is offline and also the last will
 * - `m/<from>/<to>/user` a user joined, changed or left
 * - `m/<from>/<to>/say/<uid>` public chat
 *
 * A server that sees a new `started` sends all its users again, so both sides resync after every
 * outage. Knows nothing about Discord.
 */
export class CrosschatLink extends EventEmitter<CrosschatEvents> {
	private readonly config: CrosschatConfig;
	private readonly prefix: string;
	private readonly peers: ReadonlyMap<number, Peer>;
	private readonly users = new Map<number, LocalUser>();
	private client: mqtt.MqttClient | undefined;
	private connected = false;
	private started = 0;

	constructor(config: CrosschatConfig) {
		super();
		this.config = config;
		this.prefix = config.topicPrefix ?? "crosschat/";
		this.peers = new Map(
			config.peers
				.filter(id => id !== config.serverId)
				.map(id => [id, { id, online: false, knowsUs: false, started: 0, users: new Map(), stale: new Set() }])
		);
	}

	connect(): void {
		const { server, port = 1883, username, password, clientId } = this.config.mqtt;
		const client = mqtt.connect({
			host: server,
			port,
			protocol: "mqtt",
			username,
			password,
			clientId: clientId ?? `cc${this.config.serverId}`,
			keepalive: 15,
			clean: true,
			resubscribe: false,
			reconnectPeriod: 5000,
			reconnectOnConnackError: true,
			will: {
				topic: `${this.prefix}state/${this.config.serverId}/status`,
				payload: Buffer.from('{"started":0}'),
				qos: 1,
				retain: true,
			},
		});
		this.client = client;
		client.on("connect", () => this.onConnect());
		client.on("close", () => this.onClose());
		client.on("error", error => log.warn(error, "crosschat broker"));
		client.on("message", (topic, payload, packet) => {
			try {
				this.onMessage(topic, payload, packet.retain);
			} catch (error) {
				log.error(error, `crosschat message on ${topic}`);
			}
		});
	}

	/** Without a goodbye, so that the broker publishes our last will. */
	close(): void {
		this.client?.end(true);
		this.onClose();
		for (const peer of this.peers.values()) clearTimeout(peer.pruneTimer);
	}

	/** Whether chat to and from this server goes through crosschat right now. */
	isOnline(server: number): boolean {
		const peer = this.peers.get(server);
		return this.connected && peer !== undefined && peer.online && peer.knowsUs;
	}

	/** Every server that would get a message now. */
	onlineServers(): Set<number> {
		return new Set(this.peers.values().filter(peer => peer.online).map(peer => peer.id));
	}

	/** Adds a user or changes one, does nothing when nothing changed. */
	setUser(user: LocalUser): void {
		const old = this.users.get(user.id);
		if (old && JSON.stringify(old) === JSON.stringify(user)) return;
		this.users.set(user.id, user);
		this.toPeers("user", this.joinPayload(user));
	}

	removeUser(id: number): void {
		if (this.users.delete(id)) this.toPeers("user", { cmd: "leave", id, reason: "", burst: true });
	}

	say(id: number, text: string, extra: Record<string, string> = {}, only?: ReadonlySet<number>): void {
		this.toPeers(`say/${id}`, { ...extra, say: text.slice(0, MAX_SAY) }, only);
	}

	/** burst makes the join quiet: it shows in the lists and consoles but not in everybody's chat. */
	private joinPayload(user: LocalUser): Record<string, unknown> {
		return {
			...user.extra,
			cmd: "join",
			id: user.id,
			name: user.name.slice(0, MAX_NAME),
			steamid64: user.steamId64 ?? "",
			team: user.team,
			server: String(this.config.serverId),
			burst: true,
		};
	}

	private publish(topic: string, payload: unknown, retain = false): void {
		// mqtt.js would queue it, and later the others drop it because it comes before our new status
		if (!this.connected) return;
		this.client?.publish(this.prefix + topic, JSON.stringify(payload), { qos: 1, retain });
	}

	private toPeers(path: string, payload: unknown, only?: ReadonlySet<number>): void {
		for (const peer of this.peers.values()) {
			if (peer.online && (!only || only.has(peer.id))) this.publish(`m/${this.config.serverId}/${peer.id}/${path}`, payload);
		}
	}

	private onConnect(): void {
		const id = this.config.serverId;
		this.connected = true;
		for (const peer of this.peers.values()) peer.started = 0;
		// Order matters: the stored states of the others have to arrive before their answer to ours
		this.client?.subscribe([`${this.prefix}state/+/status`, `${this.prefix}m/+/${id}/#`], { qos: 1 }, error => {
			if (error) log.error(error, "crosschat subscribe failed");
		});
		this.started = Math.max(Math.floor(Date.now() / 1000), this.started + 1);
		this.publish(`state/${id}/status`, { started: this.started }, true);
		this.publish(`state/${id}/meta`, { name: "Discord" }, true);
		log.info(`crosschat connected as server ${id}`);
	}

	private onClose(): void {
		if (this.connected) log.warn("crosschat lost the broker");
		this.connected = false;
		for (const peer of this.peers.values()) peer.online = false;
	}

	private onMessage(topic: string, payload: Buffer, retain: boolean): void {
		if (!topic.startsWith(this.prefix)) return;
		const parts = topic.slice(this.prefix.length).split("/");
		const peer = this.peers.get(Number(parts[1]));
		if (!peer || String(peer.id) !== parts[1]) return;

		if (parts[0] === "state") {
			if (parts.length !== 3 || parts[2] !== "status") return;
			// an empty payload means that the stored state was removed
			const data = payload.length === 0 ? { started: 0 } : decode(payload);
			const started = Number(data?.started);
			peer.knowsUs = Array.isArray(data?.peers) && data.peers.includes(this.config.serverId);
			if (!Number.isNaN(started)) this.onStatus(peer, started);
			return;
		}

		// nothing below may be stored on the broker, or it would be replayed on every connect
		if (parts[0] !== "m" || retain || !peer.online || parts[2] !== String(this.config.serverId)) return;
		const data = decode(payload);
		if (!data) return;

		if (parts[3] === "user" && parts.length === 4) {
			this.onUser(peer, data);
		} else if (parts[3] === "say" && parts.length === 5) {
			const user = peer.users.get(toUid(parts[4]) ?? -1);
			const text = clean(data.say, MAX_SAY).trim();
			if (user && text) this.emit("say", peer.id, user, text);
		}
	}

	private onStatus(peer: Peer, started: number): void {
		if (started === peer.started) return;
		peer.started = started;
		peer.online = started > 0;
		if (!peer.online) return;

		// it sends its users again, those it doesn't mention are gone
		peer.stale = new Set(peer.users.keys());
		clearTimeout(peer.pruneTimer);
		peer.pruneTimer = setTimeout(() => {
			for (const id of peer.stale) peer.users.delete(id);
			peer.stale.clear();
		}, STALE_GRACE * 1000);
		peer.pruneTimer.unref();

		for (const user of this.users.values()) {
			this.publish(`m/${this.config.serverId}/${peer.id}/user`, this.joinPayload(user));
		}
	}

	private onUser(peer: Peer, data: Record<string, unknown>): void {
		const id = toUid(data.id);
		if (id === undefined) return;
		peer.stale.delete(id);
		if (data.cmd === "leave") {
			peer.users.delete(id);
			return;
		}
		const old = peer.users.get(id);
		peer.users.set(id, {
			id,
			name: clean(data.name, MAX_NAME) || old?.name || "Unknown",
			steamId64: clean(data.steamid64, 32) || old?.steamId64 || "",
		});
	}
}
