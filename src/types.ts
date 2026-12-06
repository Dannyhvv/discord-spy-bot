// Types and interfaces for the application

export interface BotConfig {
  token: string;
  commandPrefix: string;
  impersonationChance: number;
  cooldownSeconds?: number;
  webPort?: number;
  apiTimeoutSeconds?: number;
  disallowedCommandChannels?: string[];
  enableLegacyImpersonation?: boolean;
  apiKey?: string;
  apiBaseUrl?: string;
  aiModel?: string;
  modelConfig: {
    maxNewTokens?: number;
    temperature?: number;
    topP?: number;
  };
}

export interface MessageContext {
  replyToId?: string;
  generatedBySpyBot?: boolean;
  id?: string;
  authorId: string;
  author: string;
  content: string;
  timestamp: number;
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export function validateConfig(config: Partial<BotConfig>): BotConfig {
  if (!config.token) {
    throw new ValidationError('Discord token is required');
  }

  return {
    token: config.token,
    commandPrefix: config.commandPrefix || '!',
    impersonationChance:
      typeof config.impersonationChance === 'number' ? config.impersonationChance : 0.2,
    cooldownSeconds:
      typeof config.cooldownSeconds === 'number' ? config.cooldownSeconds : 90,
    webPort:
      typeof process.env.WEB_PORT === 'string'
        ? parseInt(process.env.WEB_PORT, 10)
        : typeof config.webPort === 'number'
          ? config.webPort
          : 3847,
    apiTimeoutSeconds:
      typeof process.env.API_TIMEOUT_SECONDS === 'string'
        ? parseInt(process.env.API_TIMEOUT_SECONDS, 10)
        : typeof config.apiTimeoutSeconds === 'number'
          ? config.apiTimeoutSeconds
          : 60,
    disallowedCommandChannels: config.disallowedCommandChannels || ['general'],
    enableLegacyImpersonation: config.enableLegacyImpersonation === true,
    apiKey: process.env.OPENAI_API_KEY?.trim() || config.apiKey?.trim(),
    apiBaseUrl: process.env.OPENAI_BASE_URL?.trim() || config.apiBaseUrl?.trim() || 'https://api.openai.com/v1',
    aiModel: process.env.OPENAI_MODEL?.trim() || config.aiModel?.trim(),
    modelConfig: config.modelConfig || {},
  };
}
