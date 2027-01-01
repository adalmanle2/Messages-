import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export async function POST(req: Request) {
  try {
    const { message } = await req.json();
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: message,
      config: {
        systemInstruction:
          "Tu es Jarvis, un assistant amical. Tu réponds en français, de façon claire et concise.",
      },
    });
    return Response.json({ reply: response.text });
  } catch (e: any) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
