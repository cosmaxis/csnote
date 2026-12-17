import { GoogleGenAI } from "@google/genai";
import { Note } from "../types";

const getClient = () => {
  const apiKey =
    (typeof process !== "undefined" && process.env?.API_KEY) ||
    (typeof import.meta !== "undefined" &&
      (import.meta as unknown as { env?: Record<string, string | undefined> }).env
        ?.VITE_GEMINI_API_KEY);

  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
};

export const askAiAboutNotes = async (query: string, notes: Note[]): Promise<string> => {
  const client = getClient();
  if (!client) {
    return "No Gemini API key is configured in this environment. Set API_KEY or VITE_GEMINI_API_KEY to enable AI search across your workspace.";
  }

  const contextNotes = notes
    .slice(0, 50)
    .map((n) => {
      const date = new Date(n.updatedAt || n.createdAt).toLocaleDateString();
      const tagStr = n.tags.length > 0 ? ` [${n.tags.map((t) => `#${t}`).join(", ")}]` : "";
      return `--- Note (${n.type}, ${date}${tagStr}) ---\nTitle: ${n.title}\n${n.content}`;
    })
    .join("\n\n");

  const prompt = `
You are HyperNote Assistant, a concise, professional research assistant for the user's personal knowledge base.

User Question: "${query}"

Workspace Notes:
${contextNotes}

Instructions:
- Answer the question strictly based on the notes above.
- Reference relevant note titles when helpful.
- If the information does not appear in the notes, clearly state that you could not find it in the current workspace.
- Keep your tone clear, direct, and professional.
  `.trim();

  try {
    const response = await client.models.generateContent({
      model: "gemini-2.5-flash",
      contents: prompt,
    });
    return response.text || "No response was generated.";
  } catch (error) {
    console.error("Assistant error:", error);
    return "Unable to reach the assistant right now. Please try again in a moment.";
  }
};
