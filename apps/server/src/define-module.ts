/**
 * `tiny-assistant/define` for the files of the assistant folder. The running program provides it, so that folder can be
 * anywhere and needs no `node_modules`, and its tools share this process's pi-durable and pi-schema.
 */
import * as define from "@tiny/core/define";
import { plugin } from "bun";

plugin({
	name: "tiny-assistant/define",
	setup(build) {
		build.module("tiny-assistant/define", () => ({ exports: { ...define }, loader: "object" }));
	},
});
