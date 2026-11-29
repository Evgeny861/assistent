import type { z } from 'zod';
import { GeminiClassifier } from './classifier.js';

// The conversation planner depends on this contract, not on the model/provider.
// A future local model or proxy can implement it without touching bot actions.
export interface LLMProvider {
  readonly name: string;
  generateJson<T>(prompt: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T | null>;
}
class GeminiProvider implements LLMProvider {
  readonly name = 'gemini';
  private readonly client = new GeminiClassifier();
  generateJson<T>(prompt: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
    return this.client.requestJson(prompt, schema);
  }
}
export function getPlannerProvider(): LLMProvider | null {
  return process.env.GEMINI_API_KEY ? new GeminiProvider() : null;
}
