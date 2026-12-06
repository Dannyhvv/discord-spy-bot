import { buildDecisionSummaryPrompt, DecisionSummaryInput } from './decision-summary';
import OpenAI from 'openai';
import { BotConfig } from './types';
import { Logger } from './logger';

export interface ImpersonationPrompt {
  system: string;
  conversation: string;
}

export function stripReasoningArtifacts(text: string): string {
  if (!text) return '';
  let cleaned = text;

  // 1. Strip full paired thought/reasoning blocks
  cleaned = cleaned.replace(/<(think|thought|reasoning)>[\s\S]*?<\/\1>/gi, '');
  cleaned = cleaned.replace(/\[(thought|reasoning)\][\s\S]*?\[\/\1\]/gi, '');

  // 2. Strip any stray opening or closing tags (e.g. trailing </thought> or unclosed <thought>)
  cleaned = cleaned.replace(/<\/?(think|thought|reasoning)>/gi, '');
  cleaned = cleaned.replace(/\[\/?(thought|reasoning)\]/gi, '');

  return cleaned.trim();
}

export class AIManager {
  private client: OpenAI | null = null;

  constructor(private readonly logger: Logger, private readonly config: BotConfig) {}

  async initialize(): Promise<boolean> {
    const { apiKey, apiBaseUrl, aiModel, apiTimeoutSeconds } = this.config;

    if (!apiKey || !aiModel) {
      this.logger.error('Set OPENAI_API_KEY and OPENAI_MODEL or configure apiKey and aiModel.');
      return false;
    }

    this.client = new OpenAI({
      apiKey,
      baseURL: apiBaseUrl,
      timeout: (apiTimeoutSeconds ?? 60) * 1000,
      maxRetries: 1,
    });
    this.logger.info(`OpenAI-compatible client initialized for model ${aiModel}`);
    return true;
  }

  isInitialized(): boolean {
    return this.client !== null;
  }

  async generateImpersonation(prompt: ImpersonationPrompt): Promise<string> {
    if (!this.client && !(await this.initialize())) return '';

    const client = this.client;
    const model = this.config.aiModel;
    if (!client || !model) return '';

    const { maxNewTokens, temperature, topP } = this.config.modelConfig;
    const completion = await client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.conversation },
      ],
      max_tokens: maxNewTokens,
      temperature,
      top_p: topP,
    });

    const content = stripReasoningArtifacts(completion.choices[0]?.message?.content ?? '');
    return content.length > 2000 ? content.slice(0, 1997) + '...' : content;
  }

  async generateDecisionSummary(input: DecisionSummaryInput): Promise<string> {
    const summary = await this.generateImpersonation(buildDecisionSummaryPrompt(input));
    return summary.slice(0, 1000).trim();
  }
}
