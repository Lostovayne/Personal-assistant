import { createOpenAI } from "@ai-sdk/openai";
import { logger, task } from "@trigger.dev/sdk";
import { generateText } from "ai";

const openai = createOpenAI({
  baseURL: process.env.KODECLOUD_BASE_URL ?? "https://api.ai.kodekloud.com/v1",
  apiKey: process.env.KODEKLOUD_API_KEY,
});

export const generateTextTask = task({
  id: "generate-text",
  maxDuration: 60,
  run: async (payload: { prompt: string }) => {
    logger.log("Generating text", { prompt: payload.prompt });

    const result = await generateText({
      model: openai(process.env.KODECLOUD_MODEL ?? "tencent/hy4-flash"),
      prompt: payload.prompt,
    });

    return { text: result.text };
  },
});
