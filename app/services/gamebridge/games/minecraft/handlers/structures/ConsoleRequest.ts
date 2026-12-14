import type PayloadRequest from "./PayloadRequest.ts";

export default interface ConsoleRequest extends PayloadRequest {
	name: "ConsolePayload";
	data: {
		lines: Array<{
			level: string;
			text: string;
		}>;
		/** the backlog sent right after a subscribe, not live output */
		replay?: boolean;
	};
}
