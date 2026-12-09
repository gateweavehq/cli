/**
 * @typedef {"deploy" | "doctor" | "update" | "connect"} CommandKind
 * @typedef {"track" | "id"} CommandProduct
 */

/** @type {readonly { name: string, kind: CommandKind, product: CommandProduct }[]} */
export const COMMANDS = Object.freeze([
	{ name: "deploy track", kind: "deploy", product: "track" },
	{ name: "deploy id", kind: "deploy", product: "id" },
	{ name: "doctor track", kind: "doctor", product: "track" },
	{ name: "doctor id", kind: "doctor", product: "id" },
	{ name: "update track", kind: "update", product: "track" },
	{ name: "update id", kind: "update", product: "id" },
	{ name: "connect id track", kind: "connect", product: "id" },
]);

/** Every command the command line accepts, in the order its release smoke checks them. */
export const COMMAND_LIST = Object.freeze(COMMANDS.map(({ name }) => name));
