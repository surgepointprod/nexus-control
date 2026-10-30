export let token = localStorage.getItem("surge.token") ?? "";
export function setToken(t: string) { token = t; localStorage.setItem("surge.token", t); }
export async function api(method: string, path: string, body?: unknown) {
  let r: Response;
  try { r = await fetch(path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new Error(`can't reach the Nexus Control server at ${location.host} — is it running?`); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== "/api/login") { setToken(""); location.reload(); }
  if (!r.ok) throw new Error(j.error ?? (j.errors ? j.errors.join("; ") : r.statusText));
  return j;
}
