// Loaded into the test server with --import: the answers of Google to the server, for a person that
// GOOGLE_TEST_EMAIL names. Everything else goes to the network as usual.
const real = globalThis.fetch;
const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://oauth2.googleapis.com/token")) return real(input, init);
  const code = new URLSearchParams(String(init?.body ?? "")).get("code") ?? "person";
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: "https://accounts.google.com", aud: process.env.GOOGLE_CLIENT_ID, sub: `google-${code}`, email: `${code}@example.com`, email_verified: true, name: "Ada Test", picture: "https://example.com/a.png", iat: now, exp: now + 3600 };
  return Response.json({ access_token: "fake", expires_in: 3600, token_type: "Bearer", scope: "openid email profile", id_token: `${part({ alg: "RS256", kid: "1" })}.${part(claims)}.${"A".repeat(342)}` });
};
