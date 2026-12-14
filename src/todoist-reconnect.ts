import { equalSecret, json } from "./api";
import { mappings, type Job } from "./model";
import { saveTodoistTokens, tokenDigest, type Tokens } from "./tokens";

const startPath = "/oauth/todoist/reconnect";
const callbackPath = "/oauth/todoist/callback";
const cookieName = "__Host-todoist-state";

export async function todoistAuthIncident(env: Env) {
  if (env.TODOIST_TOKEN_MODE !== "rotating" || !env.TODOIST_TOKENS) return null;
  const bundle = JSON.parse(await env.TODOIST_TOKENS.get()) as Tokens;
  if (!bundle.refresh_token) return null;
  const fingerprint = await tokenDigest(bundle.refresh_token);
  let failure = await env.DB.prepare(
    "SELECT reason FROM todoist_auth_failures WHERE fingerprint=?",
  )
    .bind(fingerprint)
    .first<{ reason: string }>();
  if (!failure && bundle.expires_at <= Date.now()) {
    // An interrupted invocation can leave a durable claim without a failure row.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO todoist_auth_failures(fingerprint,reason,failed_at)
       SELECT fingerprint,?,? FROM token_rotation_guard
       WHERE fingerprint=? AND attempted_at<?`,
    )
      .bind(
        "The previous refresh did not leave a readable replacement credential",
        Date.now(),
        fingerprint,
        Date.now() - 300000,
      )
      .run();
    failure = await env.DB.prepare(
      "SELECT reason FROM todoist_auth_failures WHERE fingerprint=?",
    )
      .bind(fingerprint)
      .first<{ reason: string }>();
  }
  return failure ? { fingerprint, reason: failure.reason } : null;
}

function reconnectEnabled(env: Env): boolean {
  return (
    env.TODOIST_RECONNECT === "true" &&
    env.SYNC_ENABLED === "true" &&
    Boolean(env.ADMIN_TOKEN && env.TODOIST_USER_ID)
  );
}

async function reconnectTicket(env: Env, fingerprint: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.ADMIN_TOKEN),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`todoist-reconnect-v1:${fingerprint}`),
  );
  return Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function todoistReconnectLink(env: Env, fingerprint: string) {
  if (!reconnectEnabled(env)) return null;
  const url = new URL(startPath, env.PUBLIC_URL);
  url.searchParams.set("ticket", await reconnectTicket(env, fingerprint));
  return url.href;
}

export async function enqueueRecovery(env: Env): Promise<void> {
  const kinds = ["renew", "google", "window", "tasks", "links"] as const;
  const jobs: Job[] = mappings(env)
    .filter((mapping) => mapping.enabled !== false)
    .flatMap((mapping) => kinds.map((kind) => ({ kind, mapping: mapping.id })));
  if (jobs.length) await env.JOBS.sendBatch(jobs.map((body) => ({ body })));
}

export async function receiveTodoistReconnect(request: Request, env: Env) {
  const url = new URL(request.url);
  if (url.pathname !== startPath && url.pathname !== callbackPath) return null;
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'none'; form-action 'self' https://app.todoist.com; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": "text/html; charset=utf-8",
  });
  const page = (status: number, body: string) =>
    new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Reconnect Todoist</title><main><h1>Reconnect Todoist</h1>${body}</main></html>`,
      { status, headers },
    );
  if (!reconnectEnabled(env) || url.origin !== new URL(env.PUBLIC_URL).origin)
    return page(404, "<p>Browser reconnect is unavailable.</p>");
  const incident = await todoistAuthIncident(env);
  if (!incident)
    return page(410, "<p>This recovery link is no longer active.</p>");
  const redirectUri = new URL(callbackPath, env.PUBLIC_URL).href;
  const scope = mappings(env).some(
    (mapping) => mapping.deleteTasksOnGoogleDeletion,
  )
    ? ["data:read_write", "data:delete"]
    : ["data:read_write"];
  if (url.pathname === startPath) {
    const ticket = url.searchParams.get("ticket") || "";
    if (
      !/^[a-f0-9]{64}$/.test(ticket) ||
      !(await equalSecret(
        ticket,
        await reconnectTicket(env, incident.fingerprint),
      ))
    )
      return page(403, "<p>This recovery link is invalid.</p>");
    if (request.method === "GET")
      return page(
        200,
        '<p>Continue to Todoist and approve access for the account you sync.</p><form method="post"><button>Continue to Todoist</button></form>',
      );
    if (request.method !== "POST")
      return page(405, "<p>Method not allowed.</p>");
    if (
      request.headers.get("Sec-Fetch-Site") !== "same-origin" &&
      request.headers.get("Origin") !== url.origin
    )
      return page(403, "<p>Open the recovery link from your email.</p>");
    const state = crypto.randomUUID() + crypto.randomUUID();
    const session = await env.DB.prepare(
      `UPDATE todoist_auth_failures SET state_hash=?,state_expires=?
       WHERE fingerprint=? AND (state_hash IS NOT NULL OR state_expires IS NULL OR state_expires<=?)`,
    )
      .bind(
        await tokenDigest(state),
        Date.now() + 900000,
        incident.fingerprint,
        Date.now(),
      )
      .run();
    if (session.meta.changes !== 1)
      return page(
        409,
        "<p>Another reconnect is finishing. Try again in two minutes if needed.</p>",
      );
    const authorization = new URL("https://app.todoist.com/oauth/authorize");
    authorization.search = new URLSearchParams({
      client_id: env.TODOIST_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      state,
      scope: scope.join(","),
    }).toString();
    headers.set("Location", authorization.href);
    headers.set(
      "Set-Cookie",
      `${cookieName}=${state}; Max-Age=900; Path=/; Secure; HttpOnly; SameSite=Lax`,
    );
    return new Response(null, { status: 303, headers });
  }
  if (request.method !== "GET") return page(405, "<p>Method not allowed.</p>");
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code");
  const cookie =
    request.headers
      .get("Cookie")
      ?.match(/(?:^|; )__Host-todoist-state=([a-f0-9-]+)/)?.[1] || "";
  if (!code || state.length !== 72 || !(await equalSecret(state, cookie)))
    return page(
      400,
      "<p>Consent was not completed. Reopen the link in your email to try again.</p>",
    );
  const claim = await env.DB.prepare(
    `UPDATE todoist_auth_failures SET state_hash=NULL,state_expires=?
     WHERE fingerprint=? AND state_hash=? AND state_expires>?`,
  )
    .bind(
      Date.now() + 120000,
      incident.fingerprint,
      await tokenDigest(state),
      Date.now(),
    )
    .run();
  if (claim.meta.changes !== 1)
    return page(
      409,
      "<p>This consent session expired or was already used. Reopen the email to start again.</p>",
    );
  headers.set(
    "Set-Cookie",
    `${cookieName}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
  );
  try {
    const response = await fetch("https://api.todoist.com/oauth/access_token", {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({
        client_id: env.TODOIST_CLIENT_ID,
        client_secret: env.TODOIST_CLIENT_SECRET,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code,
      }),
    });
    if (!response.ok) throw new Error("reconnect_exchange_failed");
    const token = await response.json<
      Tokens & { expires_in: number; scope: string }
    >();
    const granted = new Set(token.scope?.split(/[\s,]+/));
    if (
      !token.access_token ||
      !token.refresh_token ||
      !Number.isFinite(token.expires_in) ||
      token.expires_in <= 0 ||
      !scope.every((permission) => granted.has(permission))
    )
      return page(
        403,
        "<p>Todoist did not grant all required permissions. Reopen the email and approve full access.</p>",
      );
    const profile = await json<{ id: string | number }>(
      "https://api.todoist.com/api/v1/user",
      token.access_token,
    );
    if (String(profile.id) !== env.TODOIST_USER_ID)
      return page(
        403,
        "<p>This is a different Todoist account. Reopen the email after signing in to the synced account.</p>",
      );
    await saveTodoistTokens(env, {
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      expires_at: Date.now() + token.expires_in * 1000,
    });
    await env.DB.prepare(
      "DELETE FROM todoist_auth_failures WHERE fingerprint=?",
    )
      .bind(incident.fingerprint)
      .run();
  } catch {
    return page(
      502,
      "<p>Todoist authorization could not be saved. Reopen the link in your email to try again.</p>",
    );
  } finally {
    await env.DB.prepare(
      "UPDATE todoist_auth_failures SET state_expires=NULL WHERE fingerprint=? AND state_hash IS NULL",
    )
      .bind(incident.fingerprint)
      .run()
      .catch(() => undefined);
  }
  try {
    await enqueueRecovery(env);
  } catch {
    return page(
      200,
      "<p>Todoist is connected. Recovery will run on the sync schedule.</p>",
    );
  }
  return page(
    200,
    "<p>Todoist is connected. Sync recovery has been queued.</p>",
  );
}
