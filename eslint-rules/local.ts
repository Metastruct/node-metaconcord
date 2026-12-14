import type { FlatConfig } from "@typescript-eslint/utils/ts-eslint";

import noUnexecutedQuery from "./no-unexecuted-query.ts";

const plugin: FlatConfig.Plugin = {
	rules: {
		"no-unexecuted-query": noUnexecutedQuery,
	},
};

export default plugin;
