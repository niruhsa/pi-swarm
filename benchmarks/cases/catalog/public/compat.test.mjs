import assert from "node:assert/strict";
import test from "node:test";
import { catalog } from "./catalog.mjs";

test("catalog compat", async () => {
	await assert.rejects(
		catalog(async () => {
			throw Error("down");
		}),
		/down/,
	);
});
