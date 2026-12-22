import type { WebApp } from "#/app/services/webapp/index.ts";

/** Short links that used to live on the metastruct.net express server. */
const REDIRECTS: Record<string, string> = {
	"/loadingscreen": "https://loadingscreen.metastruct.net/",
	"/gallery": "https://loadingscreen.metastruct.net/",
	"/gitlab": "https://gitlab.com/metastruct",
	"/github": "https://github.com/metastruct",
	"/msdnaa": "https://www3.metastruct.net/msdnaa",
	"/discord": "https://discord.gg/CHuxFSd",
	"/re": "https://g2cf.metastruct.net/reauth",
};

export default function redirects(webApp: WebApp): void {
	for (const [path, target] of Object.entries(REDIRECTS)) {
		webApp.app.get(path, (_, res) => res.redirect(target));
	}
}
