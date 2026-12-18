// The rule now lives in message-identity.js so the send reply-target guard
// cannot drift from it.  Re-exported here to keep this module's public API.
export { assertMessageIdentity } from "./message-identity.js";
