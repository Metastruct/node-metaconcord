import type PayloadRequest from "./PayloadRequest.ts";

export default interface StatusRequest extends PayloadRequest {
	name: "StatusPayload";
	data: {
		hostname: string;
		version: string;
		maxPlayers: number;
		/** seconds since server start */
		uptime: number;
		players: Array<{
			nick: string;
			uuid: string;
		}>;
	};
}
