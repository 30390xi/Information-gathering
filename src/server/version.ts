import { readFileSync } from "node:fs";

/** 舆情系统版本（package.json）；本机采集器和它用同一个版本号 */
export const VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
