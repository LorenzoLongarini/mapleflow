import { credentialNames, getCredential } from "../app/credentialStore.js";

/** Lightweight credential check that does not generate content or consume media. */
export async function verifyGeminiApiKey(apiKey: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
      headers: { "x-goog-api-key": apiKey },
      signal: controller.signal
    });
    if (response.ok) return;
    if (response.status === 401 || response.status === 403) {
      throw new Error("Google rejected this API key. Check the key and its Gemini API permissions.");
    }
    throw new Error(`Google could not verify this API key (HTTP ${response.status}). Try again shortly.`);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Gemini key check timed out. Check your internet connection and retry.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function generateImageWithGemini(prompt: string): Promise<Buffer> {
  const { GoogleGenerativeAI } = await importGemini();
  const apiKey = await requireApiKey();
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash-image" });

  const result = await model.generateContent({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ["IMAGE", "TEXT"] } as Record<string, unknown>
  });

  type InlineDataPart = { inlineData: { data: string; mimeType: string } };
  const parts = (result.response.candidates?.[0]?.content?.parts ?? []) as unknown[];
  const imagePart = parts.find(
    (p: unknown): p is InlineDataPart => !!(p as InlineDataPart).inlineData?.data
  );
  if (!imagePart) throw new Error("Gemini returned no image in generate_image response.");
  return Buffer.from(imagePart.inlineData.data, "base64");
}

async function requireApiKey(): Promise<string> {
  const envKey = process.env.GEMINI_API_KEY?.trim();
  let key = envKey;
  if (!key) key = await getCredential(credentialNames.geminiApiKey);
  if (!key) throw new Error(
    "Gemini API key not configured. Set GEMINI_API_KEY or save a key in Windows Credential Manager."
  );
  return key;
}

async function importGemini(): Promise<typeof import("@google/generative-ai")> {
  try {
    return await import("@google/generative-ai");
  } catch {
    throw new Error("Package @google/generative-ai not installed. Run: npm install @google/generative-ai");
  }
}
