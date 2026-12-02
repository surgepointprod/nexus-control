export let token = localStorage.getItem("surge.token") ?? "";
export function setToken(t: string) { token = t; localStorage.setItem("surge.token", t); }
/** The router the UI is showing. Routing / configuration endpoints go to that router (/api/routers/:id/…). */
export let routerId = 1;
export function setRouterId(id: number) { routerId = id; }
const SCOPED = /^\/api\/(take|vsources|vdests|config\/(size|connection|sources|dests|virtuals|subs)|resync|follows|subscriptions|divergence|locks|policy|log|tally\/override)(\/|$)/;
export const rpath = (p: string) => (routerId !== 1 && SCOPED.test(p) ? p.replace(/^\/api\//, `/api/routers/${routerId}/`) : p);
export async function api(method: string, path: string, body?: unknown) {
  let r: Response; path = rpath(path);
  try { r = await fetch(path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new Error(`can't reach the Nexus Control server at ${location.host} — is it running?`); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== "/api/login") { setToken(""); location.reload(); }
  if (!r.ok) throw new Error(j.error ?? (j.errors ? j.errors.join("; ") : r.statusText));
  return j;
}
