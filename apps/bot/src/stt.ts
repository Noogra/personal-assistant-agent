// Speech-to-text for WhatsApp voice notes, via the Gemini API (free-tier key
// from https://aistudio.google.com/apikey). WhatsApp voice notes arrive as
// OGG/Opus, which Gemini accepts as inline audio.

import type { Env } from './env.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const TRANSCRIBE_PROMPT =
  'Transcribe this voice message verbatim. It is most likely in Hebrew, possibly with occasional English words. Output ONLY the transcription text — no commentary, no quotes, no translation.';

// Tried in order. Pinned generations, not "-latest" aliases: Google silently
// repointed gemini-flash-lite-latest to 3.5-flash-lite, whose Hebrew audio
// transcription is garbage, and retired gemini-2.0-flash outright (404) —
// which is how voice notes broke without any code change. The lite model
// stays last: inaccurate, but better than dropping the voice note when the
// flash tiers are rate-limited or flaking.
const FALLBACK_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite'];

export class GeminiTranscriber {
  private readonly models: string[];

  constructor(apiKey: string, model: string) {
    this.apiKey = apiKey;
    this.models = [model, ...FALLBACK_MODELS.filter((m) => m !== model)];
  }
  private readonly apiKey: string;

  async transcribe(audio: Buffer, mimeType: string): Promise<string> {
    let lastError: unknown;
    for (const model of this.models) {
      try {
        return await this.transcribeWith(model, audio, mimeType);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  private async transcribeWith(model: string, audio: Buffer, mimeType: string): Promise<string> {
    const res = await fetch(`${API_BASE}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: TRANSCRIBE_PROMPT },
              { inline_data: { mime_type: mimeType, data: audio.toString('base64') } },
            ],
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`Gemini API ${res.status} (${model}): ${(await res.text()).slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .join('')
      .trim();
    if (!text) throw new Error(`Gemini (${model}) returned an empty transcription.`);
    return text;
  }
}

// Null until GEMINI_API_KEY is configured — voice notes get a hint reply.
export function createTranscriber(env: Env): GeminiTranscriber | null {
  if (!env.GEMINI_API_KEY) return null;
  return new GeminiTranscriber(env.GEMINI_API_KEY, env.GEMINI_MODEL);
}
