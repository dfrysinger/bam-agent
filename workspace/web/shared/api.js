// Shared JSON API fetch helpers with consistent error parsing.

export async function apiJson(url, opts = {}) {
  const r = await fetch(url, opts);
  const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!r.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${r.status}`);
  }
  return data;
}

export async function apiGet(url, opts = {}) {
  return apiJson(url, { cache: 'no-store', ...opts });
}

export async function apiPost(url, body = {}, opts = {}) {
  const { headers, ...rest } = opts || {};
  return apiJson(url, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
    ...rest,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
  });
}

export async function apiDelete(url, opts = {}) {
  return apiJson(url, { method: 'DELETE', ...opts });
}
