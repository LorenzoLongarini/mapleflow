const serviceName = "MapleFlow";

export const credentialNames = {
  geminiApiKey: "gemini_api_key",
  openaiApiKey: "openai_api_key",
  replicateApiKey: "replicate_api_key",
  stabilityApiKey: "stability_api_key"
} as const;

export async function getCredential(name: string): Promise<string | undefined> {
  const keytar = await importKeytar();
  return (await keytar.getPassword(serviceName, name)) ?? undefined;
}

export async function setCredential(name: string, value: string): Promise<void> {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("credential value must be non-empty");
  const keytar = await importKeytar();
  await keytar.setPassword(serviceName, name, trimmed);
}

export async function deleteCredential(name: string): Promise<boolean> {
  const keytar = await importKeytar();
  return keytar.deletePassword(serviceName, name);
}

export async function hasCredential(name: string): Promise<boolean> {
  return (await getCredential(name)) !== undefined;
}

type KeytarApi = Pick<typeof import("keytar"), "getPassword" | "setPassword" | "deletePassword">;

async function importKeytar(): Promise<KeytarApi> {
  try {
    const imported = await import("keytar") as unknown as KeytarApi & { default?: KeytarApi };
    return typeof imported.setPassword === "function" ? imported : imported.default as KeytarApi;
  } catch {
    throw new Error("Package keytar is required for Windows Credential Manager integration.");
  }
}
