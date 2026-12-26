// "Continue with Google and allow <agent>": one click that covers the sign-in and the permission.
//
// The person clicks on our /login page, which names the agent. The choice waits here while Google signs
// the person in, and /consent then uses it. It counts only for the exact authorization request that the
// page showed (every parameter: client, redirect URI, scope, resource, PKCE challenge, state), only in
// the browser that has the cookie, once, and for 10 minutes. In every other case /consent asks.
//
// In memory only: after a restart /consent asks. Never log the cookie or the request.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const ALLOW_TTL_MS = 10 * 60_000;
const MAX_CHOICES = 2_000;
/**
 * The parameters that Better Auth adds when it signs the request for a page, and max_age, which the
 * sign-in satisfies. They differ between /login and /consent.
 */
const NOT_BOUND = new Set(["sig", "exp", "ba_iat", "ba_pl", "ba_param", "max_age"]);

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest();

/** A hash of all that the authorization request asks for. The caller has checked the signature of the query. */
export function bindRequest(oauthQuery: string): Buffer {
  const bound: [string, string][] = [];
  for (const [name, value] of new URLSearchParams(oauthQuery)) {
    if (NOT_BOUND.has(name)) continue;
    // The sign-in itself answers prompt=login, so the request on /consent no longer has it.
    const kept = name === "prompt" ? value.split(" ").filter((part) => part && part !== "login").join(" ") : value;
    if (name !== "prompt" || kept) bound.push([name, kept]);
  }
  bound.sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  return sha256(JSON.stringify(bound));
}

export class AllowChoices {
  /** By the SHA-256 hash of the cookie. */
  private readonly choices = new Map<string, { request: Buffer; at: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Keeps the choice and returns the cookie value that can use it. */
  keep(oauthQuery: string): string {
    const now = this.now();
    for (const [key, choice] of this.choices) if (choice.at + ALLOW_TTL_MS <= now) this.choices.delete(key);
    while (this.choices.size >= MAX_CHOICES) this.choices.delete(this.choices.keys().next().value!);
    const cookie = randomBytes(32).toString("base64url");
    this.choices.set(sha256(cookie).toString("hex"), { request: bindRequest(oauthQuery), at: now });
    return cookie;
  }

  /**
   * Uses a choice up, whatever the answer is. True only when it was made for this request, is not too
   * old, and the person signed in after it: a session from before the click is not what it allowed.
   */
  use(cookie: string | undefined, oauthQuery: string, signedInAt: number): boolean {
    if (!cookie) return false;
    const key = sha256(cookie).toString("hex");
    const choice = this.choices.get(key);
    this.choices.delete(key);
    if (!choice || choice.at + ALLOW_TTL_MS <= this.now() || signedInAt < choice.at) return false;
    return timingSafeEqual(choice.request, bindRequest(oauthQuery));
  }
}
