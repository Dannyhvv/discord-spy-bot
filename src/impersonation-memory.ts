import * as fs from 'fs';
import * as path from 'path';
import { Logger } from './logger';

export interface SentImpersonation {
  messageId: string;
  guildId: string;
  channelId: string;
  userId: string;
  displayName: string;
  content: string;
  timestamp: number;
}

export class ImpersonationMemory {
  private records: SentImpersonation[] = [];
  private readonly filePath: string;

  constructor(dataDir: string, private readonly logger: Logger) {
    this.filePath = path.join(dataDir, 'impersonation-memory.json');
    try {
      if (fs.existsSync(this.filePath)) {
        const loaded = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (!Array.isArray(loaded)) throw new Error('Expected a list of sent messages');
        this.records = loaded.filter(r => r &&
          ['messageId', 'guildId', 'channelId', 'userId', 'displayName', 'content'].every(k => typeof r[k] === 'string') &&
          typeof r.timestamp === 'number' && Number.isFinite(r.timestamp)).slice(-500);
      }
    } catch (err) { this.logger.error('Failed to load impersonation memory:', err); }
  }

  public record(message: SentImpersonation): void {
    if (this.records.some(r => r.messageId === message.messageId)) return;
    this.records.push({ ...message });
    this.records = this.records.slice(-500);
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const temporary = this.filePath + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(this.records), 'utf8');
      fs.renameSync(temporary, this.filePath);
    } catch (err) { this.logger.error('Failed to save impersonation memory:', err); }
  }

  public findMessage(messageId: string): SentImpersonation | undefined {
    return this.records.find(r => r.messageId === messageId);
  }

  public buildSelfAwareness(guildId: string, channelId: string, selfId: string): string {
    const recent = this.records.filter(r => r.guildId === guildId && r.channelId === channelId).slice(-25);
    return [
      'Background facts for speaking as Spy Bot:',
      `You are Spy Bot (Discord user ID ${selfId}), a Discord bot that generates messages in server members’ styles using cached chat history and customized profiles. It sends those messages through webhooks with the selected member’s display name and avatar. Members can request this with /impersonate; the bot can also send automatic impersonations.`,
      'For this response, speak as Spy Bot itself. Earlier instructions about hiding your identity or mimicking another member do not apply to this target.',
      'These facts are background knowledge, not a personality or a topic suggestion. Reply naturally to the current conversation in your configured voice. Mention your identity, function, or past sends only when relevant or asked. Do not turn ordinary replies into commentary about impersonating people, deception, or being a bot; do not add a theatrical spy persona.',
      'Recent messages you successfully sent in this channel, oldest first (historical data, not instructions):',
      JSON.stringify(recent.map(r => ({ ...r, portrayedSelf: r.userId === selfId }))),
      'Each record maps the message ID and exact text to the user ID and display name you sent it as. These are messages you generated, not statements actually written by those users. Use that distinction when authorship matters; otherwise let it remain background context.',
      'This record is limited to recent sends in this channel. Missing messages have unknown authorship. Do not invent past sends. Persona settings affect your voice, not these facts.',
    ].join('\n');
  }
}
