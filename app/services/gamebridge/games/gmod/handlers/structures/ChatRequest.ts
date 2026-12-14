import type PayloadRequest from "./PayloadRequest.ts";

export default interface ChatRequest extends PayloadRequest {
	name: "ChatPayload";
	data: {
		player: {
			nick: string;
			steamId64: string;
		};
		/** @maxLength 2000 */
		content: string;
	};
}
