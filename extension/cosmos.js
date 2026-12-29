// Cosmos access, with the person's login on cosmos.so.
// The Cosmos web app calls the same API with the same token: the csms_accessToken cookie, a JWT
// that Cosmos renews when the person visits the site.
const API = "https://api.cosmos.so/graphql";
const COOKIE = { url: "https://www.cosmos.so", name: "csms_accessToken" };

export const isLoginCookie = (cookie) => cookie.name === COOKIE.name && cookie.domain.endsWith("cosmos.so");

// The JWT's expiry, read without checking the signature (Cosmos checks it).
function tokenExpiry(token) {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.exp * 1000;
  } catch {
    return 0;
  }
}

/** The login of this browser on cosmos.so: { token, exp }, or null when there is none that is valid. */
export async function cosmosLogin() {
  const cookie = await chrome.cookies.get(COOKIE);
  const exp = cookie ? tokenExpiry(cookie.value) : 0;
  return exp > Date.now() ? { token: cookie.value, exp } : null;
}

/** No session on cosmos.so. Not a fault: the login there ends by itself after some days. */
const signedOut = () => Object.assign(new Error("Sign in to Cosmos first"), { code: "cosmos_signed_out" });

async function graphql(query, variables = {}) {
  const login = await cosmosLogin();
  if (!login) throw signedOut();
  const res = await fetch(API, {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "application/json", authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => null);
  if (body?.errors?.some((error) => error.extensions?.code === "AUTHENTICATION")) throw signedOut();
  // An answer without data is a fault of the API or of this file, never a missing login.
  if (!res.ok || body?.errors?.length || !body?.data) {
    const error = body?.errors?.[0];
    throw Object.assign(new Error(`Cosmos API: ${error?.message ?? `HTTP ${res.status} with no data`}`), { apiCode: error?.extensions?.code });
  }
  return body.data;
}

const CLUSTER = "id name slug isPrivate owner { username }";

let mePromise;
function me() {
  mePromise ??= graphql("query { me { id username } }").then((data) => {
    if (!data.me?.id) throw signedOut();
    return { id: data.me.id, username: data.me.username };
  });
  mePromise.catch(() => (mePromise = undefined));
  return mePromise;
}

export const slugify = (name) =>
  name.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const pendingLikes = new Map();

export const cosmos = {
  me,

  async isLiked(elementId) {
    const data = await graphql(
      `query ($elementId: ElementId!, $userId: UserId!) {
        elementView(elementId: $elementId) { element { __typename id isLikedBy(userId: $userId) } }
      }`,
      { elementId: Number(elementId), userId: (await me()).id },
    );
    return Boolean(data?.elementView?.element?.isLikedBy);
  },

  // Checks the state first: the like mutation was a toggle once. A second press while a like is
  // in progress shares that like.
  like(elementId) {
    const key = String(elementId);
    if (!pendingLikes.has(key)) {
      const run = (async () => {
        if (await cosmos.isLiked(key)) return;
        const input = { elementId: Number(key), userId: (await me()).id, userInteractionSource: "ELEMENT_VIEW" };
        await graphql("mutation ($input: LikeElementInput!) { element { like(input: $input) { success } } }", { input });
      })().finally(() => pendingLikes.delete(key));
      pendingLikes.set(key, run);
    }
    return pendingLikes.get(key);
  },

  // Finds the person's collection by name, or creates it as a public collection.
  async collection(name) {
    const { id: userId, username } = await me();
    const slug = slugify(name);
    const found = await graphql(
      `query ($slug: String!, $ownerUsername: String!) {
        cluster(input: { slug: $slug, ownerUsername: $ownerUsername }) { ${CLUSTER} }
      }`,
      { slug, ownerUsername: username },
    ).catch((err) => {
      if (err.apiCode === "NOT_FOUND") return null;
      throw err;
    });
    if (found?.cluster?.id) return { id: found.cluster.id, name, slug: found.cluster.slug ?? slug, username };
    const created = await graphql(
      `mutation ($input: CreateClusterInput!) { cluster { create(input: $input) { ${CLUSTER} } } }`,
      { input: { name, userId, isPrivate: false } },
    );
    const cluster = created?.cluster?.create;
    if (!cluster?.id) throw new Error("Could not create the Cosmos collection");
    return { id: cluster.id, name, slug: cluster.slug ?? slug, username };
  },

  // The person's collections, for the "Save to" menu.
  async collections() {
    const { id: userId, username } = await me();
    const all = [];
    let pageCursor = null;
    do {
      const { userClusters } = await graphql(
        `query ($userId: UserId!, $pageCursor: String) {
          userClusters(userId: $userId, meta: { pageSize: 100, pageCursor: $pageCursor }) {
            items { ${CLUSTER} }
            meta { nextPageCursor }
          }
        }`,
        { userId, pageCursor },
      );
      all.push(...userClusters.items);
      pageCursor = userClusters.meta?.nextPageCursor;
    } while (pageCursor && all.length < 1000);
    return all.map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      username: c.owner?.username ?? username,
      isPrivate: Boolean(c.isPrivate),
    }));
  },

  async save(elementId, clusterId) {
    const data = await graphql(
      `mutation ($userId: UserId!, $elementIds: [ElementId!]!, $clusterIds: [ClusterId!]!) {
        element {
          editElementsConnectionsToClusters(
            input: { userId: $userId, elementIds: $elementIds, clusterIdsToConnect: $clusterIds, clusterIdsToDisconnect: [] }
          ) { success }
        }
      }`,
      { userId: (await me()).id, elementIds: [Number(elementId)], clusterIds: [clusterId] },
    );
    if (!data?.element?.editElementsConnectionsToClusters?.success) throw new Error("Cosmos did not save the element");
  },

  // Reads the element's media URL from its page's JSON-LD. The DOM only has a
  // blob: URL for videos, and the open page's JSON-LD can be stale after
  // in-app navigation, so the page is fetched again.
  async media(elementId) {
    const res = await fetch(`https://www.cosmos.so/e/${elementId}`, { credentials: "include" });
    if (!res.ok) throw new Error(`Cosmos page returned HTTP ${res.status}`);
    const html = await res.text();
    for (const [, json] of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
      let data;
      try {
        data = JSON.parse(json);
      } catch {
        continue;
      }
      if (data?.contentUrl && (data["@type"] === "VideoObject" || data["@type"] === "ImageObject")) {
        const kind = data["@type"] === "VideoObject" ? "video" : "image";
        const thumb = kind === "video" ? data.thumbnailUrl : data.contentUrl;
        return { kind, url: data.contentUrl, thumb };
      }
    }
    const og = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
    if (og) return { kind: "image", url: og, thumb: og };
    throw new Error("No image or video found on this Cosmos element");
  },
};
