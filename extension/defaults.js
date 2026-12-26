// Settings shared by the background worker and the popup.
export const DEFAULT_SETTINGS = { collection: "Agent references", likeOnCopy: true, saveOnCopy: true, saveOtherSites: true };

// The server with the vault, the welcome page and the MCP endpoint.
export const SERVER = "https://tasteref.henrikkvamme.no";

// What "Connect Cosmos" asks for. Without it, cosmos.so is a site like any other.
export const COSMOS_ACCESS = { permissions: ["cookies"], origins: ["https://www.cosmos.so/*"] };
