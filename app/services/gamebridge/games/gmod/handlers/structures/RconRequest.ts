import type PayloadRequest from "./PayloadRequest.ts";

export default interface RconRequest extends PayloadRequest {
	name: "RconPayload";
	data: {
		identifier: string;
		returns: string[];
		errors: string[];
		stdout: string;
	};
}
