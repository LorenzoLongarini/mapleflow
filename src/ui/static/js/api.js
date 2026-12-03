import { log } from "./log.js";
import { refresh } from "./refresh.js";
import { state } from "./state.js";

export async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || response.statusText);
  return data;
}

export async function tool(name, body = {}) {
  // Counted so the external-change poll does not mistake this window's own
  // edit, seen on the server before the reply arrives, for someone else's.
  state.pendingLocalEdits += 1;
  state.localEditSerial += 1;
  try {
    const result = await api(`/api/tools/${name}`, {
      method: "POST",
      body: JSON.stringify(body)
    });
    log(`${name}: ${JSON.stringify(result)}`);
    await refresh();
    return result;
  } finally {
    state.pendingLocalEdits -= 1;
  }
}
