import type PayloadRequest from "./PayloadRequest.ts";

export default interface StatsRequest extends PayloadRequest {
	name: "StatsPayload";
	data: {
		/** Process CPU as a percentage of one core. */
		cpu: number;
		/** Approximate working set in bytes. */
		memUsed: number;
		/** Physical memory in bytes. */
		memMax: number;
		/** Incoming game connection bytes per second. */
		netRx: number;
		/** Outgoing game connection bytes per second. */
		netTx: number;
		fps: number;
		players: number;
		maxPlayers: number;
	};
}
