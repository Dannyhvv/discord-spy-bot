import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

export type ActivityStage = 'context' | 'generating' | 'drafted' | 'sending' | 'sent' | 'skipped' | 'failed';
export interface ActivityPreview {
  id: string;
  userId: string;
  persona: string;
  channel: string;
  channelId: string;
  stage: ActivityStage;
  summary: string;
  startedAt: number;
  updatedAt: number;
  contextMessages?: number;
  goal?: string;
  delivery?: 'bot account' | 'webhook';
  draft?: string;
  sentMessages?: number;
  decisionSummary?: string;
  decisionSummaryStatus?: 'pending' | 'ready' | 'unavailable';
}

/** Application state and public decision summaries; never prompts or private reasoning. */
export class ActivityPreviewStore {
  private readonly filePath: string;
  constructor(dataDir: string) { this.filePath = path.join(dataDir, 'activity-preview.json'); }
  public snapshot(): ActivityPreview[] {
    try {
      const records = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return Array.isArray(records) ? records.slice(-30) : [];
    } catch { return []; }
  }
  private write(records: ActivityPreview[]): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const temporary = this.filePath + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(records.slice(-30)), { mode: 0o600 });
      fs.renameSync(temporary, this.filePath);
    } catch { /* Preview availability must never prevent message delivery. */ }
  }
  public begin(userId: string, persona: string, channelId: string, channel: string): string {
    const id = randomUUID();
    const now = Date.now();
    this.write([...this.snapshot(), { id, userId, persona, channelId, channel, stage: 'context', summary: 'Loading conversation context and persona settings.', startedAt: now, updatedAt: now }]);
    return id;
  }
  public setDecisionSummary(id: string, status: 'pending' | 'ready' | 'unavailable', summary = ''): void {
    this.write(this.snapshot().map(record => record.id === id ? {
      ...record, decisionSummaryStatus: status, decisionSummary: status === 'ready' ? summary.slice(0, 1000) : undefined,
    } : record));
  }
  public update(id: string, stage: ActivityStage, summary: string, details: Partial<Pick<ActivityPreview, 'contextMessages' | 'goal' | 'delivery' | 'draft' | 'sentMessages'>> = {}): void {
    this.write(this.snapshot().map(record => record.id === id ? { ...record, ...details, stage, summary, updatedAt: Date.now() } : record));
  }
}
