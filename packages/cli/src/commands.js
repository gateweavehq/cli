export const DEPLOY_TRACK = "deploy track";
export const DEPLOY_ID = "deploy id";
export const DOCTOR_TRACK = "doctor track";
export const DOCTOR_ID = "doctor id";
export const UPDATE_TRACK = "update track";
export const UPDATE_ID = "update id";
export const CONNECT_ID_TRACK = "connect id track";

/** Every command the command line accepts, in the order its release smoke checks them. */
export const COMMAND_LIST = Object.freeze([
	DEPLOY_TRACK,
	DEPLOY_ID,
	DOCTOR_TRACK,
	DOCTOR_ID,
	UPDATE_TRACK,
	UPDATE_ID,
	CONNECT_ID_TRACK,
]);
