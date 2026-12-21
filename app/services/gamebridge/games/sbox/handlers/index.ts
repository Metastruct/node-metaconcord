import type SboxConnection from "../SboxConnection.ts";
import ChatPayload from "./ChatPayload.ts";
import type Payload from "./Payload.ts";
import StatusPayload from "./StatusPayload.ts";

// The wire-protocol name (e.g. "ChatPayload") the s&box bridge sends is the
// handler class's own declared name, so no separate name mapping is needed.
const handlers: Array<typeof Payload> = [
	ChatPayload,
	StatusPayload,
];

export function attachHandlers(connection: SboxConnection): void {
	for (const handler of handlers) {
		connection.on(handler.name, data => handler.handle(data, connection));
		handler.initialize(connection);
	}
}

export { default as ChatPayload } from "./ChatPayload.ts";
export { default as Payload } from "./Payload.ts";
export { default as StatusPayload } from "./StatusPayload.ts";
