import { consoleHub } from "../../../consoleHub.ts";
import type SboxConnection from "../SboxConnection.ts";
import Payload from "./Payload.ts";
import requestSchema from "./structures/ConsoleRequest.json" with { type: "json" };
import responseSchema from "./structures/ConsoleResponse.json" with { type: "json" };
import type { ConsoleRequest } from "./structures/index.ts";

/**
 * The s&box bridge's console stream for the website's rocket page, and the
 * subscribe/unsubscribe/command control messages going the other way.
 */
export default class ConsolePayload extends Payload {
	protected static override requestSchema = requestSchema;
	protected static override responseSchema = responseSchema;

	static override async initialize(server: SboxConnection): Promise<void> {
		consoleHub.start("sbox", server);
		server.wsConnection?.on("close", () =>
			consoleHub.mark("sbox", server.config.id, "disconnected")
		);
	}

	static override async handle(payload: ConsoleRequest, server: SboxConnection): Promise<void> {
		super.handle(payload, server);
		const { lines, replay } = payload.data;
		consoleHub.emit("sbox", server.config.id, { type: "lines", lines, replay: !!replay });
	}
}
