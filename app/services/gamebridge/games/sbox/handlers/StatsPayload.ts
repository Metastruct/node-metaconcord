import { Ajv } from "ajv";

import type SboxConnection from "../SboxConnection.ts";
import Payload from "./Payload.ts";
import type { StatsRequest } from "./structures/index.ts";
import requestSchema from "./structures/StatsRequest.json" with { type: "json" };

const valid = new Ajv().compile<StatsRequest>(requestSchema);

export default class StatsPayload extends Payload {
	static override async handle(payload: StatsRequest, server: SboxConnection): Promise<void> {
		if (!valid(payload) || Object.values(payload.data).some(value => value < 0)) return;
		const { maxPlayers, fps, ...sample } = payload.data;
		server.maxPlayers = maxPlayers;
		server.bridge.statsFor("sbox", server.config.id).push({
			t: Date.now(),
			...sample,
			tick: fps,
		});
	}
}
