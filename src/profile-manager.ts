import { ActivityPreviewStore } from './activity-preview';
import { BotControls } from './bot-controls';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from './logger';
import { MessageContext } from './types';

export interface PunctuationStyle {
  usesTrailingPeriods: boolean;
  usesExclamation: boolean;
  usesQuestionMarks: boolean;
  usesEllipsis: boolean;
  usesTildes: boolean;
}

export interface BurstStyle {
  sendsMultiLine: boolean;
  avgLinesPerMessage: number;
}

export interface FormattingStyle {
  usesMarkdownCode: boolean;
  usesStrikethrough: boolean;
  usesBoldOrItalics: boolean;
  usesSpoilers: boolean;
  usesKeysmash: boolean;
}

export type ProfileConfidence = 'high' | 'medium' | 'low' | 'insufficient';

export interface UserProfile {
  customInstructions?: string;
  manualOverrides?: Partial<Omit<UserProfile, 'manualOverrides'>>;
  userId: string;
  username: string;
  isBot: boolean;
  typicalLength:
    | 'very short (1–4 words)'
    | 'short (5–12 words)'
    | 'medium (13–25 words)'
    | 'long (26+ words)';
  avgWords: number;
  maxObservedWords: number;
  tone: string;
  usesShorthand: boolean;
  usesCapsEmphasis: boolean;
  distinctiveVocab: string[];
  allLowercase: boolean;
  capitalisesFirst: boolean;
  usesPunctuation: boolean;
  usesEmoji: boolean;
  omitsApostrophes: boolean;
  favoriteSlang: string[];
  favoriteEmojis: string[];
  favoriteEmoticons: string[];
  catchphrases: string[];
  opinions: string[];
  exampleMessages: string[];
  punctuationStyle?: PunctuationStyle;
  burstStyle?: BurstStyle;
  formattingStyle?: FormattingStyle;
  laughterStyle?: string[];
  sampleConfidence?: ProfileConfidence;
  customEmojis?: string[];
  lastUpdated: number;
  messageCountAtLastBuild: number;
  totalMessagesProcessed?: number;
}

const NOISE_PREFIXES = [
  '!', '/', '?', '.', '$', '-', '>', ';', '~', '+', '%', '&', '^', '*', '\\', '=', '|'
];

const BOT_COMMAND_PREFIXES = [
  'pls ', 'm!', 't!', 'k!', 'p!', 'r!', 'b!', ';;', ',,'
];

const EMOTICON_RE = /(:\)|:\(|:D|:d|XD|xd|:3|-_-|:\/|;\)|o_o|O_O|\^\^|:P|:p|<3|T_T|\._\.|:\\|:o|:O|:>|:<|0_0|;_;)/g;

export function isLikelyNoise(content: string): boolean {
  if (!content) return true;
  const trimmed = content.trim();
  if (!trimmed) return true;

  // Keep recognized standalone emoticons like :) :D <3 :3 :/
  if (new RegExp(EMOTICON_RE).test(trimmed) && trimmed.length <= 5) return false;

  // Ultra-short non-alphanumeric noise (e.g. single symbols or typo blurts like "l;", ".-", ";.", "?/")
  if (trimmed.length <= 1) return true;
  if (trimmed.length <= 2 && /[^a-zA-Z0-9\s]/.test(trimmed)) {
    return true;
  }

  // Command prefixes
  if (NOISE_PREFIXES.some(p => trimmed.startsWith(p))) return true;
  if (BOT_COMMAND_PREFIXES.some(p => trimmed.toLowerCase().startsWith(p))) return true;

  // Code blocks / dumps / markdown fences
  if (trimmed.startsWith('```') || /^```[\s\S]*```$/i.test(trimmed)) return true;

  // Stack traces, system/build outputs, log messages
  if (/^\s*(error|traceback|exception|stack trace|npm err|fatal|warning):/i.test(trimmed)) return true;
  if (/^\s*at\s+\S+\s+\(.*:\d+:\d+\)/.test(trimmed)) return true;

  // Number lists, prime dumps, coordinates, or data dumps
  if (/^(\d+([,\s]+\d+)+)$/.test(trimmed)) return true;
  const numTokens = (trimmed.match(/\b\d+\b/g) || []).length;
  if (numTokens >= 7) return true;
  const digits = (trimmed.match(/\d/g) || []).length;
  if (trimmed.length >= 25 && digits / trimmed.length > 0.45) return true;
  if (/^(0x[0-9a-fA-F]{2,}(\s+|$))+/.test(trimmed)) return true;

  // Walls of emojis / emoji spam (5+ emojis with negligible text)
  const emojiMatches = trimmed.match(new RegExp(EMOJI_RE, 'gu')) || [];
  if (emojiMatches.length >= 5) {
    const nonEmoji = trimmed.replace(new RegExp(EMOJI_RE, 'gu'), '').replace(/\s+/g, '');
    if (nonEmoji.length <= 3) return true;
  }

  // Discord bot proxy / metadata headers & progress bars
  if (trimmed.includes('Referenced Message Metadata') || trimmed.startsWith('[===')) return true;
  if (/\[[#\s=]+\]\s*\d+\/\d+/i.test(trimmed)) return true;
  if (/^\s*\[#+\s*\]/i.test(trimmed)) return true;

  // Bridge bot mirrored prefixes
  if (/^\[[^\]]+\]:\s*/.test(trimmed)) return true;

  // UUIDs, serials, key hashes
  if (/^[a-z0-9]{4,}(-[a-z0-9]{4,}){2,}$/i.test(trimmed)) return true;

  // Repetitive character spam (e.g. "aaaaaaa", "????????", ".......")
  if (/^(.)\1{4,}$/.test(trimmed)) return true;

  // Bot debug / error templates
  if (trimmed.includes('sorry to #commands') || trimmed.includes('`$AMOUNT`')) return true;

  // Pure URLs, Discord CDN attachments, Tenor/Giphy GIFs
  if (/^https?:\/\/\S+$/i.test(trimmed)) return true;
  if (/^https?:\/\/(media\.discordapp\.net|cdn\.discordapp\.com|tenor\.com|giphy\.com)\/\S+$/i.test(trimmed)) return true;

  // Pure Discord user/role/channel mentions
  if (/^(<[@#&]?!?\d+>\s*)+$/.test(trimmed)) return true;

  return false;
}

const SLANG_PATTERNS = [
  'lmao', 'lmfao', 'lol', 'rofl', 'bruh', 'bro', 'fr', 'frfr', 'ngl', 'tbh', 'imo', 'imho',
  'idk', 'idc', 'idek', 'smh', 'rip', 'gg', 'nah', 'yea', 'yeah', 'yep', 'nope',
  'omg', 'omfg', 'tf', 'wtf', 'rn', 'afaik', 'istg', 'ong', 'ratio', 'based',
  'cringe', 'cap', 'valid', 'wild', 'crazy', 'sus', 'goat', 'fire', 'lit',
  'aint', "ain't", 'gonna', 'wanna', 'gotta', 'kinda', 'sorta', 'dunno', 'finna', 'bet',
  'wth', 'asf', 'fr tho', 'ggs', 'alr', 'deadass', 'no shot', 'lowkey', 'highkey'
];

// Matches full emoji grapheme clusters while strictly excluding bare variation selectors (\uFE0F / \uFE0E)
export const EMOJI_RE = /(?:[\u{1F300}-\u{1FAFF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F1E6}-\u{1F1FF}](?:[\u{FE00}-\u{FE0F}\u{1F3FB}-\u{1F3FF}])?(?:\u{200D}[\u{1F300}-\u{1FAFF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F1E6}-\u{1F1FF}](?:[\u{FE00}-\u{FE0F}\u{1F3FB}-\u{1F3FF}])?)*)/u;

const DISCORD_CUSTOM_EMOJI_RE = /<a?:([a-zA-Z0-9_]+):(\d+)>/g;

const CONTRACTION_WITH_APOS = /\b(don't|can't|won't|i'm|it's|that's|you're|they're|we're|didn't|doesn't|isn't|aren't|wasn't|weren't|couldn't|wouldn't|shouldn't|haven't|hasn't|hadn't|i've|you've|we've|they've|i'll|you'll|he'll|she'll|we'll|they'll|i'd|you'd|he'd|she'd|we'd|they'd|let's|who's|what's|where's)\b/gi;
const CONTRACTION_WITHOUT_APOS = /\b(dont|cant|wont|im|its|thats|youre|theyre|were|didnt|doesnt|isnt|arent|wasnt|werent|couldnt|wouldnt|shouldnt|havent|hasnt|hadnt|ive|youve|weve|theyve|ill|youll|hell|shell|well|theyll|id|youd|hed|shed|wed|theyd|lets|whos|whats|wheres)\b/gi;

const EXPANDED_CONTRACTIONS_MAP: Record<string, string> = {
  "don't": 'dont',
  "can't": 'cant',
  "won't": 'wont',
  "i'm": 'im',
  "it's": 'its',
  "that's": 'thats',
  "you're": 'youre',
  "they're": 'theyre',
  "we're": 'were',
  "didn't": 'didnt',
  "doesn't": 'doesnt',
  "isn't": 'isnt',
  "aren't": 'arent',
  "wasn't": 'wasnt',
  "weren't": 'werent',
  "couldn't": 'couldnt',
  "wouldn't": 'wouldnt',
  "shouldn't": 'shouldnt',
  "haven't": 'havent',
  "hasn't": 'hasnt',
  "hadn't": 'hadnt',
  "i've": 'ive',
  "you've": 'youve',
  "we've": 'weve',
  "they've": 'theyve',
  "i'll": 'ill',
  "you'll": 'youll',
  "he'll": 'hell',
  "she'll": 'shell',
  "we'll": 'well',
  "they'll": 'theyll',
  "i'd": 'id',
  "you'd": 'youd',
  "he'd": 'hed',
  "she'd": 'shed',
  "we'd": 'wed',
  "they'd": 'theyd',
  "let's": 'lets',
  "who's": 'whos',
  "what's": 'whats',
  "where's": 'wheres',
  "when's": 'whens',
  "why's": 'whys',
  "how's": 'hows',
};

export function stripApostrophesFromContractions(text: string): string {
  return text.replace(
    /\b(don't|can't|won't|i'm|it's|that's|you're|they're|we're|didn't|doesn't|isn't|aren't|wasn't|weren't|couldn't|wouldn't|shouldn't|haven't|hasn't|hadn't|i've|you've|we've|they've|i'll|you'll|he'll|she'll|we'll|they'll|i'd|you'd|he'd|she'd|we'd|they'd|let's|who's|what's|where's|when's|why's|how's)\b/gi,
    match => {
      const lower = match.toLowerCase();
      const rep = EXPANDED_CONTRACTIONS_MAP[lower] || match;
      return match[0] === match[0].toUpperCase() && match[0] !== match[0].toLowerCase()
        ? rep.charAt(0).toUpperCase() + rep.slice(1)
        : rep;
    }
  );
}

const COMMON_STOP_WORDS = new Set([
  'the', 'and', 'that', 'have', 'for', 'not', 'with', 'you', 'this', 'but',
  'his', 'from', 'they', 'say', 'her', 'she', 'will', 'one', 'all', 'would',
  'there', 'their', 'what', 'out', 'about', 'who', 'get', 'which', 'go', 'when',
  'make', 'can', 'like', 'time', 'no', 'just', 'him', 'know', 'take', 'people',
  'into', 'year', 'your', 'good', 'some', 'could', 'them', 'see', 'other',
  'than', 'then', 'now', 'look', 'only', 'come', 'its', 'over', 'think', 'also',
  'back', 'after', 'use', 'two', 'how', 'our', 'work', 'first', 'well', 'way',
  'even', 'new', 'want', 'because', 'any', 'these', 'give', 'day', 'most', 'us',
  'was', 'are', 'been', 'has', 'had', 'did', 'does', 'were', 'im', 'its', 'dont',
  'cant', 'thats', 'is', 'am', 'be', 'to', 'of', 'in', 'it', 'on', 'at',
  'by', 'as', 'an', 'a', 'or', 'so', 'if', 'up', 'my', 'me', 'we', 'he',
  'too', 'very', 'much', 'more', 'own', 'same', 'such', 'why', 'here', 'where',
  'got', 'didnt', 'wont', 'youre', 'theyre', 'ive', 'id', 'ill', 'being',
  'each', 'few', 'both', 'between', 'under', 'down', 'again', 'further',
  // Contraction fragments / stems that often slip through:
  'don', 'didn', 'doesn', 'wasn', 'weren', 'couldn', 'wouldn', 'shouldn',
  'hasn', 'haven', 'hadn', 'isn', 'aren', 'aint',
  // Common conversation filler words:
  'should', 'would', 'could', 'might', 'must', 'yeah', 'yep', 'nope', 'nah',
  'yes', 'okay', 'alr', 'already', 'still', 'ever', 'never', 'always', 'really',
  'actually', 'probably', 'maybe', 'something', 'anything', 'nothing', 'everything',
  'someone', 'anyone', 'everyone', 'thing', 'things', 'stuff', 'said', 'told',
  'sure', 'fine', 'many', 'less', 'right', 'around', 'though', 'thru',
  'through', 'since', 'until', 'while', 'before', 'across', 'gonna', 'wanna', 'gotta'
]);

export function extractCleanWords(msg: string): string[] {
  const stripped = msg
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/<[@#&]?!?\d+>/g, ' ')
    .replace(/<a?:[a-zA-Z0-9_]+:\d+>/g, ' ');

  // Normalize contractions: e.g. "don't" -> "dont", "veto's" -> "vetos"
  const normalized = stripped.replace(/(\b[a-zA-Z]+)'([a-zA-Z]+\b)/g, '$1$2').toLowerCase();

  return normalized
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !COMMON_STOP_WORDS.has(w) && !/^\d+$/.test(w));
}

function pickRepresentativeExamples(msgs: string[], avgWords: number, n: number): string[] {
  if (msgs.length === 0) return [];

  // Filter messages to clean, conversational candidates
  const candidates = msgs.filter(m => {
    const trimmed = m.trim();
    if (trimmed.length < 3 || trimmed.length > 200) return false;
    if (isLikelyNoise(trimmed)) return false;
    if (trimmed.includes('http://') || trimmed.includes('https://')) return false;
    if ((trimmed.match(/\n/g) || []).length > 2) return false;
    if (trimmed.includes('Referenced Message Metadata') || trimmed.includes('iterations')) return false;
    return true;
  });

  if (candidates.length <= n) return candidates;

  // Score candidate messages by how well they reflect typical length and conversational texture
  const scored = candidates.map(msg => {
    const words = msg.split(/\s+/).filter(Boolean).length;
    const lengthDelta = Math.abs(words - avgWords);
    let score = 100 - lengthDelta * 4;

    // Slight bonus for containing slang, emoticons, or formatting
    if (SLANG_PATTERNS.some(s => new RegExp(`\\b${s}\\b`, 'i').test(msg))) score += 15;
    if (CONTRACTION_WITH_APOS.test(msg) || CONTRACTION_WITHOUT_APOS.test(msg)) score += 10;
    if (EMOTICON_RE.test(msg)) score += 10;
    if (/`[^`]+`|~~[^~]+~~|\*[^*]+\*/.test(msg)) score += 8;

    return { msg, score, words };
  });

  // Sort by score
  scored.sort((a, b) => b.score - a.score);

  // Pick diverse examples across short, medium, and signature styles
  const selected: string[] = [];
  const seenLengths = new Set<number>();

  for (const item of scored) {
    if (selected.length >= n) break;
    // Encourage length variety
    if (!seenLengths.has(item.words) || selected.length > n / 2) {
      selected.push(item.msg.length > 180 ? item.msg.substring(0, 177) + '...' : item.msg);
      seenLengths.add(item.words);
    }
  }

  // Backfill if needed
  if (selected.length < n) {
    for (const item of scored) {
      if (selected.length >= n) break;
      if (!selected.includes(item.msg)) {
        selected.push(item.msg.length > 180 ? item.msg.substring(0, 177) + '...' : item.msg);
      }
    }
  }

  return selected;
}

export class ProfileManager {
  public readonly controls: BotControls;
  public readonly activity: ActivityPreviewStore;
  private readonly logger: Logger;
  private readonly dataDir: string;
  private readonly filePath: string;
  private profiles = new Map<string, UserProfile>();
  private messageCache = new Map<string, string[]>();
  private newMessagesSinceBuild = new Map<string, number>();
  private saveTimeout: NodeJS.Timeout | null = null;

  constructor(logger: Logger, dataDir: string) {
    this.controls = new BotControls(dataDir);
    this.activity = new ActivityPreviewStore(dataDir);
    this.logger = logger;
    this.dataDir = dataDir;
    this.filePath = path.join(this.dataDir, 'profiles.json');
    this.ensureDataDirectory();
    this.load();
  }

  private ensureDataDirectory(): void {
    if (!fs.existsSync(this.dataDir)) {
      try {
        fs.mkdirSync(this.dataDir, { recursive: true });
      } catch (err) {
        this.logger.error('Failed to create data directory:', err);
      }
    }
  }

  public computeGlobalDocumentFrequency(): { docFreq: Map<string, number>; totalUsers: number } {
    const docFreq = new Map<string, number>();
    let totalUsers = 0;

    for (const [, msgs] of this.messageCache.entries()) {
      if (!msgs || msgs.length === 0) continue;
      totalUsers++;
      const userUniqueWords = new Set<string>();
      for (const msg of msgs) {
        if (isLikelyNoise(msg)) continue;
        for (const w of extractCleanWords(msg)) {
          userUniqueWords.add(w);
        }
      }
      for (const w of userUniqueWords) {
        docFreq.set(w, (docFreq.get(w) ?? 0) + 1);
      }
    }

    return { docFreq, totalUsers: Math.max(totalUsers, 1) };
  }

  public load(): void {
    if (!fs.existsSync(this.filePath)) {
      this.logger.info('No existing profiles.json found. Starting fresh profile database.');
      return;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const data = JSON.parse(raw);

      if (data.messages && typeof data.messages === 'object') {
        for (const [id, msgs] of Object.entries(data.messages)) {
          if (Array.isArray(msgs)) {
            // Clean noise from loaded message history so old number dumps or metadata lines are dropped
            const cleanMsgs = msgs.filter(m => typeof m === 'string' && !isLikelyNoise(m));
            this.messageCache.set(id, cleanMsgs);
          }
        }
      }

      if (data.profiles && typeof data.profiles === 'object') {
        for (const [id, prof] of Object.entries(data.profiles)) {
          this.profiles.set(id, this.sanitizeLoadedProfile(prof, id));
        }
      }

      // Automatically upgrade profiles that used older schemas or had missing vocabulary / tokenization bugs
      let upgradedCount = 0;
      const { docFreq, totalUsers } = this.computeGlobalDocumentFrequency();
      for (const [id, prof] of this.profiles.entries()) {
        const msgs = this.messageCache.get(id) ?? [];
        if (
          data.version < 3 ||
          !prof.sampleConfidence ||
          !prof.formattingStyle ||
          prof.distinctiveVocab.includes('don') ||
          (prof.distinctiveVocab.length === 0 && msgs.length >= 3) ||
          prof.favoriteEmojis.includes('\uFE0F')
        ) {
          const upgraded = this.buildProfileFromMessages(
            id,
            prof.username,
            msgs,
            prof.isBot,
            docFreq,
            totalUsers
          );
          Object.assign(upgraded, prof.manualOverrides, { manualOverrides: prof.manualOverrides || {} });
          this.profiles.set(id, upgraded);
          upgradedCount++;
        }
      }

      this.logger.info(
        `Loaded ${this.profiles.size} persistent profiles (${upgradedCount} upgraded to v3 schema) and ${this.messageCache.size} user message histories from disk.`
      );

      if (upgradedCount > 0 || (data.version && data.version < 3)) {
        this.save();
      }
    } catch (err) {
      this.logger.error('Failed to load profiles.json from disk:', err);
    }
  }

  public save(): void {
    this.ensureDataDirectory();
    try {
      const profilesObj: Record<string, UserProfile> = {};
      for (const [id, prof] of this.profiles.entries()) {
        profilesObj[id] = prof;
      }

      const messagesObj: Record<string, string[]> = {};
      for (const [id, msgs] of this.messageCache.entries()) {
        messagesObj[id] = msgs;
      }

      const payload = JSON.stringify(
        {
          version: 3,
          updatedAt: Date.now(),
          profiles: profilesObj,
          messages: messagesObj,
        },
        null,
        2
      );

      fs.writeFileSync(this.filePath, payload, 'utf8');
    } catch (err) {
      this.logger.error('Failed to save profiles.json to disk:', err);
    }
  }

  public saveDebounced(): void {
    if (this.saveTimeout) return;
    this.saveTimeout = setTimeout(() => {
      this.saveTimeout = null;
      this.save();
    }, 5000);
  }

  private sanitizeLoadedProfile(prof: any, id: string): UserProfile {
    // Clean out bare variation selectors like "\uFE0F" from old profiles
    const rawEmojis = Array.isArray(prof.favoriteEmojis) ? prof.favoriteEmojis : [];
    const favoriteEmojis = rawEmojis.filter(
      (e: string) => typeof e === 'string' && e !== '\uFE0F' && e !== '\uFE0E' && e.trim().length > 0
    );

    const punctuationStyle: PunctuationStyle = prof.punctuationStyle ?? {
      usesTrailingPeriods: Boolean(prof.usesPunctuation),
      usesExclamation: false,
      usesQuestionMarks: false,
      usesEllipsis: false,
      usesTildes: false,
    };

    const burstStyle: BurstStyle = prof.burstStyle ?? {
      sendsMultiLine: false,
      avgLinesPerMessage: 1,
    };

    const formattingStyle: FormattingStyle = prof.formattingStyle ?? {
      usesMarkdownCode: false,
      usesStrikethrough: false,
      usesBoldOrItalics: false,
      usesSpoilers: false,
      usesKeysmash: false,
    };

    const msgCount =
      typeof prof.messageCountAtLastBuild === 'number' ? prof.messageCountAtLastBuild : 0;
    let sampleConfidence: ProfileConfidence = prof.sampleConfidence;
    if (!sampleConfidence) {
      if (msgCount < 5) sampleConfidence = 'insufficient';
      else if (msgCount < 20) sampleConfidence = 'low';
      else if (msgCount < 60) sampleConfidence = 'medium';
      else sampleConfidence = 'high';
    }

    return {
      customInstructions: typeof prof.customInstructions === 'string' ? prof.customInstructions : '',
      manualOverrides: prof.manualOverrides || {},
      userId: prof.userId || id,
      username: prof.username || 'unknown',
      isBot: Boolean(prof.isBot),
      typicalLength: prof.typicalLength || 'short (5–12 words)',
      avgWords: typeof prof.avgWords === 'number' ? prof.avgWords : 8,
      maxObservedWords: typeof prof.maxObservedWords === 'number' ? prof.maxObservedWords : 15,
      tone:
        prof.tone ||
        (prof.isBot ? 'philosophical / analytical and articulate' : 'casual / conversational'),
      usesShorthand: Boolean(prof.usesShorthand),
      usesCapsEmphasis: Boolean(prof.usesCapsEmphasis),
      distinctiveVocab: Array.isArray(prof.distinctiveVocab) ? prof.distinctiveVocab : [],
      allLowercase: Boolean(prof.allLowercase),
      capitalisesFirst: Boolean(prof.capitalisesFirst),
      usesPunctuation: Boolean(prof.usesPunctuation),
      usesEmoji: Boolean(prof.usesEmoji),
      omitsApostrophes: Boolean(prof.omitsApostrophes),
      favoriteSlang: Array.isArray(prof.favoriteSlang) ? prof.favoriteSlang : [],
      favoriteEmojis,
      favoriteEmoticons: Array.isArray(prof.favoriteEmoticons) ? prof.favoriteEmoticons : [],
      catchphrases: Array.isArray(prof.catchphrases) ? prof.catchphrases : [],
      opinions: Array.isArray(prof.opinions) ? prof.opinions : [],
      exampleMessages: Array.isArray(prof.exampleMessages) ? prof.exampleMessages : [],
      punctuationStyle,
      burstStyle,
      formattingStyle,
      laughterStyle: Array.isArray(prof.laughterStyle) ? prof.laughterStyle : [],
      sampleConfidence,
      customEmojis: Array.isArray(prof.customEmojis) ? prof.customEmojis : [],
      lastUpdated: typeof prof.lastUpdated === 'number' ? prof.lastUpdated : Date.now(),
      messageCountAtLastBuild: msgCount,
      totalMessagesProcessed:
        typeof prof.totalMessagesProcessed === 'number' ? prof.totalMessagesProcessed : msgCount,
    };
  }

  public cacheMessage(userId: string, content: string): void {
    if (!content) return;
    const clean = content.trim();
    if (!clean || isLikelyNoise(clean)) return;

    const msgs = this.messageCache.get(userId) ?? [];
    if (!msgs.includes(clean)) {
      msgs.push(clean);
      const curNew = this.newMessagesSinceBuild.get(userId) ?? 0;
      this.newMessagesSinceBuild.set(userId, curNew + 1);
    }
    // Retain up to 400 messages for rich stylistic and vocabulary variety across server channels
    if (msgs.length > 400) msgs.shift();
    this.messageCache.set(userId, msgs);
    this.saveDebounced();
  }

  public getCachedMessages(userId: string): string[] {
    return this.messageCache.get(userId) ?? [];
  }

  /**
   * Returns existing compiled profile if available and still fresh.
   * Only recomputes when new message volume is significant or schema was upgraded.
   */
  public getOrBuildProfile(
    userId: string,
    username: string,
    history: MessageContext[],
    isBotTarget?: boolean
  ): UserProfile {
    const existing = this.profiles.get(userId);
    const newMsgCount = this.newMessagesSinceBuild.get(userId) ?? 0;
    const hoursSinceUpdate = existing ? (Date.now() - existing.lastUpdated) / (1000 * 60 * 60) : 999;

    // Fast path: reuse existing profile if fresh and built with full schema
    if (
      existing &&
      existing.messageCountAtLastBuild > 0 &&
      Array.isArray(existing.distinctiveVocab) &&
      !existing.distinctiveVocab.includes('don') &&
      existing.punctuationStyle &&
      existing.formattingStyle &&
      existing.sampleConfidence &&
      newMsgCount < 8 &&
      !(hoursSinceUpdate > 6 && newMsgCount >= 3)
    ) {
      return existing;
    }

    // Merge recent channel history messages into user cache
    const fromHistory = (history || [])
      .filter(m => m && !m.generatedBySpyBot && m.content && (userId ? m.authorId === userId : m.author === username))
      .map(m => m.content);

    for (const msg of fromHistory) {
      this.cacheMessage(userId, msg);
    }

    const allMsgs = this.messageCache.get(userId) ?? [];
    const isBot = Boolean(isBotTarget || existing?.isBot);

    const { docFreq, totalUsers } = this.computeGlobalDocumentFrequency();
    const newProfile = this.buildProfileFromMessages(
      userId,
      username,
      allMsgs,
      isBot,
      docFreq,
      totalUsers
    );
    Object.assign(newProfile, existing?.manualOverrides, { manualOverrides: existing?.manualOverrides || {} });
    this.profiles.set(userId, newProfile);
    this.newMessagesSinceBuild.set(userId, 0);
    this.saveDebounced();

    return newProfile;
  }

  public getAllProfiles(): UserProfile[] {
    return Array.from(this.profiles.values());
  }

  public getProfile(userId: string): UserProfile | undefined {
    return this.profiles.get(userId);
  }

  public updateProfile(userId: string, updates: Partial<UserProfile>): UserProfile | null {
    const existing = this.profiles.get(userId);
    if (!existing) return null;

    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw new Error('Profile updates must be an object');
    }
    const editable = ['username', 'isBot', 'typicalLength', 'avgWords', 'maxObservedWords',
      'tone', 'usesShorthand', 'usesCapsEmphasis', 'distinctiveVocab', 'allLowercase',
      'capitalisesFirst', 'usesPunctuation', 'usesEmoji', 'omitsApostrophes', 'favoriteSlang',
      'favoriteEmojis', 'favoriteEmoticons', 'catchphrases', 'opinions', 'exampleMessages',
      'punctuationStyle', 'burstStyle', 'formattingStyle', 'laughterStyle', 'customEmojis',
      'customInstructions'];
    const clean: Record<string, any> = {};
    for (const key of editable) {
      if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
      const value = (updates as any)[key];
      const reference = (existing as any)[key];
      if (['punctuationStyle', 'burstStyle', 'formattingStyle'].includes(key)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid ' + key);
        clean[key] = { ...reference };
        for (const field of Object.keys(reference || {})) {
          if (!(field in value)) continue;
          if (typeof value[field] !== typeof reference[field] ||
              (typeof value[field] === 'number' && (!Number.isFinite(value[field]) || value[field] < 1 || value[field] > 20))) {
            throw new Error('Invalid ' + key + '.' + field);
          }
          clean[key][field] = value[field];
        }
      } else if (Array.isArray(reference)) {
        if (!Array.isArray(value) || value.length > 100 || value.some(v => typeof v !== 'string' || v.length > 4000)) throw new Error('Invalid ' + key);
        clean[key] = value.map(v => v.trim()).filter(Boolean);
      } else {
        const expected = key === 'customInstructions' ? 'string' : typeof reference;
        if (typeof value !== expected || (typeof value === 'string' && value.length > 4000)) throw new Error('Invalid ' + key);
        if (typeof value === 'number' && (!Number.isFinite(value) || value < 1 || value > 2000)) throw new Error('Invalid ' + key);
        clean[key] = typeof value === 'string' ? value.trim() : value;
      }
    }
    if ('username' in clean && !clean.username) throw new Error('Username is required');
    if ('typicalLength' in clean && !['very short (1–4 words)', 'short (5–12 words)', 'medium (13–25 words)', 'long (26+ words)'].includes(clean.typicalLength)) throw new Error('Invalid typicalLength');
    const updated: UserProfile = {
      ...existing, ...clean, userId, lastUpdated: Date.now(),
      manualOverrides: { ...existing.manualOverrides, ...clean },
    };

    this.profiles.set(userId, updated);
    this.save();
    return updated;
  }

  public deleteProfile(userId: string): boolean {
    const deleted = this.profiles.delete(userId);
    if (deleted) {
      this.save();
    }
    return deleted;
  }

  public regenerateProfile(userId: string): UserProfile | null {
    const existing = this.profiles.get(userId);
    const msgs = this.messageCache.get(userId) ?? [];
    const username = existing?.username || 'unknown';
    const isBot = Boolean(existing?.isBot);

    const { docFreq, totalUsers } = this.computeGlobalDocumentFrequency();
    const regenerated = this.buildProfileFromMessages(
      userId,
      username,
      msgs,
      isBot,
      docFreq,
      totalUsers
    );
    Object.assign(regenerated, existing?.manualOverrides, { manualOverrides: existing?.manualOverrides || {} });
    this.profiles.set(userId, regenerated);
    this.newMessagesSinceBuild.set(userId, 0);
    this.save();
    return regenerated;
  }

  public resetCustomizations(userId: string): UserProfile | null {
    const existing = this.profiles.get(userId);
    if (!existing) return null;
    existing.manualOverrides = {};
    existing.customInstructions = '';
    return this.regenerateProfile(userId);
  }

  public regenerateAllProfiles(): { total: number; regenerated: number } {
    let count = 0;
    const { docFreq, totalUsers } = this.computeGlobalDocumentFrequency();
    for (const [userId, prof] of this.profiles.entries()) {
      const msgs = this.messageCache.get(userId) ?? [];
      const regenerated = this.buildProfileFromMessages(
        userId,
        prof.username,
        msgs,
        prof.isBot,
        docFreq,
        totalUsers
      );
      Object.assign(regenerated, prof.manualOverrides, { manualOverrides: prof.manualOverrides || {} });
      this.profiles.set(userId, regenerated);
      this.newMessagesSinceBuild.set(userId, 0);
      count++;
    }
    this.save();
    return { total: this.profiles.size, regenerated: count };
  }

  public deleteCachedMessage(userId: string, messageIndex: number): boolean {
    const msgs = this.messageCache.get(userId);
    if (!msgs || messageIndex < 0 || messageIndex >= msgs.length) return false;
    msgs.splice(messageIndex, 1);
    this.messageCache.set(userId, msgs);
    this.save();
    return true;
  }

  public clearCachedMessages(userId: string): boolean {
    if (!this.messageCache.has(userId)) return false;
    this.messageCache.set(userId, []);
    this.save();
    return true;
  }

  public getStats(): { profileCount: number; messageCount: number; botCount: number; humanCount: number } {
    let botCount = 0;
    let humanCount = 0;
    let messageCount = 0;
    for (const prof of this.profiles.values()) {
      if (prof.isBot) botCount++;
      else humanCount++;
    }
    for (const msgs of this.messageCache.values()) {
      messageCount += msgs.length;
    }
    return {
      profileCount: this.profiles.size,
      messageCount,
      botCount,
      humanCount,
    };
  }

  public buildProfileFromMessages(
    userId: string,
    username: string,
    rawMsgs: string[],
    isBot: boolean,
    docFreq?: Map<string, number>,
    totalUsers?: number
  ): UserProfile {
    const userMsgs = [...new Set(rawMsgs)].filter(m => typeof m === 'string' && !isLikelyNoise(m));

    // Sample confidence level
    let sampleConfidence: ProfileConfidence;
    if (userMsgs.length < 5) sampleConfidence = 'insufficient';
    else if (userMsgs.length < 20) sampleConfidence = 'low';
    else if (userMsgs.length < 60) sampleConfidence = 'medium';
    else sampleConfidence = 'high';

    if (userMsgs.length === 0) {
      if (isBot) {
        return {
          userId,
          username,
          isBot: true,
          typicalLength: 'long (26+ words)',
          avgWords: 80,
          maxObservedWords: 200,
          tone: 'philosophical / analytical and articulate',
          usesShorthand: false,
          usesCapsEmphasis: false,
          distinctiveVocab: [],
          allLowercase: false,
          capitalisesFirst: true,
          usesPunctuation: true,
          usesEmoji: false,
          omitsApostrophes: false,
          favoriteSlang: [],
          favoriteEmojis: [],
          favoriteEmoticons: [],
          catchphrases: [],
          opinions: [],
          exampleMessages: [],
          punctuationStyle: {
            usesTrailingPeriods: true,
            usesExclamation: false,
            usesQuestionMarks: true,
            usesEllipsis: false,
            usesTildes: false,
          },
          burstStyle: {
            sendsMultiLine: true,
            avgLinesPerMessage: 3,
          },
          formattingStyle: {
            usesMarkdownCode: false,
            usesStrikethrough: false,
            usesBoldOrItalics: false,
            usesSpoilers: false,
            usesKeysmash: false,
          },
          laughterStyle: [],
          sampleConfidence: 'insufficient',
          customEmojis: [],
          lastUpdated: Date.now(),
          messageCountAtLastBuild: 0,
          totalMessagesProcessed: 0,
        };
      }

      return {
        userId,
        username,
        isBot: false,
        typicalLength: 'short (5–12 words)',
        avgWords: 8,
        maxObservedWords: 15,
        tone: 'casual / conversational',
        usesShorthand: false,
        usesCapsEmphasis: false,
        distinctiveVocab: [],
        allLowercase: false,
        capitalisesFirst: true,
        usesPunctuation: false,
        usesEmoji: false,
        omitsApostrophes: false,
        favoriteSlang: [],
        favoriteEmojis: [],
        favoriteEmoticons: [],
        catchphrases: [],
        opinions: [],
        exampleMessages: [],
        punctuationStyle: {
          usesTrailingPeriods: false,
          usesExclamation: false,
          usesQuestionMarks: false,
          usesEllipsis: false,
          usesTildes: false,
        },
        burstStyle: {
          sendsMultiLine: false,
          avgLinesPerMessage: 1,
        },
        formattingStyle: {
          usesMarkdownCode: false,
          usesStrikethrough: false,
          usesBoldOrItalics: false,
          usesSpoilers: false,
          usesKeysmash: false,
        },
        laughterStyle: [],
        sampleConfidence: 'insufficient',
        customEmojis: [],
        lastUpdated: Date.now(),
        messageCountAtLastBuild: 0,
        totalMessagesProcessed: 0,
      };
    }

    // Word count metrics with trimmed mean to prevent outlier dumps from skewing stats
    const rawWordCounts = userMsgs
      .map(m => m.split(/\s+/).filter(Boolean).length)
      .sort((a, b) => a - b);
    let effectiveWordCounts = rawWordCounts;
    if (rawWordCounts.length >= 20) {
      const trimCount = Math.floor(rawWordCounts.length * 0.05);
      effectiveWordCounts = rawWordCounts.slice(trimCount, rawWordCounts.length - trimCount);
    }
    const avgWords =
      Math.round(
        (effectiveWordCounts.reduce((s, c) => s + c, 0) / (effectiveWordCounts.length || 1)) * 10
      ) / 10;
    const maxObservedWords = Math.max(...rawWordCounts, 1);

    let typicalLength: UserProfile['typicalLength'];
    if (avgWords <= 4.5) typicalLength = 'very short (1–4 words)';
    else if (avgWords <= 12.5) typicalLength = 'short (5–12 words)';
    else if (avgWords <= 25.5) typicalLength = 'medium (13–25 words)';
    else typicalLength = 'long (26+ words)';

    // Capitalisation analysis
    const capCount = userMsgs.filter(m => /^[A-Z]/.test(m)).length;
    const capitalisesFirst = capCount / userMsgs.length > 0.45;
    const allLowercase = capCount / userMsgs.length < 0.25;

    // Detailed punctuation style
    const periodCount = userMsgs.filter(m => /\.\s*$/.test(m)).length;
    const exclamationCount = userMsgs.filter(m => /!\s*$/.test(m)).length;
    const questionCount = userMsgs.filter(m => /\?\s*$/.test(m)).length;
    const ellipsisCount = userMsgs.filter(m => /\.{2,}/.test(m)).length;
    const tildeCount = userMsgs.filter(m => /~/.test(m)).length;

    const usesTrailingPeriods = periodCount / userMsgs.length > 0.3;
    const usesExclamation = exclamationCount / userMsgs.length > 0.15;
    const usesQuestionMarks = questionCount / userMsgs.length > 0.15;
    const usesEllipsis = ellipsisCount / userMsgs.length > 0.12;
    const usesTildes = tildeCount / userMsgs.length > 0.08;

    const punctuationStyle: PunctuationStyle = {
      usesTrailingPeriods,
      usesExclamation,
      usesQuestionMarks,
      usesEllipsis,
      usesTildes,
    };
    const usesPunctuation = usesTrailingPeriods || periodCount / userMsgs.length > 0.25;

    // Burst style (multi-line vs single blurt)
    const multiLineMsgs = userMsgs.filter(m => m.includes('\n')).length;
    const sendsMultiLine = multiLineMsgs / userMsgs.length > 0.15;
    const avgLinesPerMessage =
      Math.round(
        (userMsgs.reduce((acc, m) => acc + m.split('\n').filter(Boolean).length, 0) /
          userMsgs.length) *
          10
      ) / 10;
    const burstStyle: BurstStyle = {
      sendsMultiLine,
      avgLinesPerMessage,
    };

    // Discord formatting habits
    const usesMarkdownCode =
      userMsgs.filter(m => /`[^`]+`/.test(m)).length / userMsgs.length > 0.04;
    const usesStrikethrough =
      userMsgs.filter(m => /~~[^~]+~~/.test(m)).length / userMsgs.length > 0.02;
    const usesBoldOrItalics =
      userMsgs.filter(m => /\*[^*]+\*|_[^_]+_/.test(m)).length / userMsgs.length > 0.04;
    const usesSpoilers =
      userMsgs.filter(m => /\|\|[^|]+\|\|/.test(m)).length / userMsgs.length > 0.02;
    const keysmashCount = userMsgs.filter(m =>
      /\b(?=[a-z]{6,}\b)(?!.*[aeiouy]{3})[asdfghjklqwertyuiopzxcvbnm]+\b/i.test(m)
    ).length;
    const usesKeysmash = keysmashCount >= 2;

    const formattingStyle: FormattingStyle = {
      usesMarkdownCode,
      usesStrikethrough,
      usesBoldOrItalics,
      usesSpoilers,
      usesKeysmash,
    };

    // Emojis, Emoticons & Discord Custom Emojis
    const emojisFound = new Map<string, number>();
    const emoticonsFound = new Map<string, number>();
    const customEmojisFound = new Map<string, number>();

    for (const msg of userMsgs) {
      // Standard Unicode emojis
      const emojis = msg.match(new RegExp(EMOJI_RE, 'gu'));
      if (emojis) {
        for (const e of emojis) {
          if (e !== '\uFE0F' && e !== '\uFE0E' && e.trim().length > 0) {
            emojisFound.set(e, (emojisFound.get(e) ?? 0) + 1);
          }
        }
      }

      // Discord custom emojis <:name:id>
      let customMatch: RegExpExecArray | null;
      const customEmojiRe = new RegExp(DISCORD_CUSTOM_EMOJI_RE);
      while ((customMatch = customEmojiRe.exec(msg)) !== null) {
        const emojiFormatted = customMatch[0];
        customEmojisFound.set(emojiFormatted, (customEmojisFound.get(emojiFormatted) ?? 0) + 1);
      }

      // Text emoticons
      const emoticons = msg.match(EMOTICON_RE);
      if (emoticons) {
        for (const e of emoticons) {
          emoticonsFound.set(e, (emoticonsFound.get(e) ?? 0) + 1);
        }
      }
    }

    const favoriteEmojis = [...emojisFound.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([e]) => e);

    const favoriteEmoticons = [...emoticonsFound.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([e]) => e);

    const customEmojis = [...customEmojisFound.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([e]) => e);

    const usesEmoji =
      favoriteEmojis.length > 0 || favoriteEmoticons.length > 0 || customEmojis.length > 0;

    // Apostrophes in contractions
    let withAposCount = 0;
    let withoutAposCount = 0;
    for (const msg of userMsgs) {
      const withM = msg.match(CONTRACTION_WITH_APOS);
      if (withM) withAposCount += withM.length;
      const withoutM = msg.match(CONTRACTION_WITHOUT_APOS);
      if (withoutM) withoutAposCount += withoutM.length;
    }
    const omitsApostrophes = withoutAposCount > withAposCount;

    // Slang detection
    const slangCount = new Map<string, number>();
    for (const msg of userMsgs) {
      const lower = msg.toLowerCase();
      for (const slang of SLANG_PATTERNS) {
        const regex = new RegExp(`\\b${slang}\\b`, 'i');
        if (regex.test(lower)) {
          slangCount.set(slang, (slangCount.get(slang) ?? 0) + 1);
        }
      }
    }
    const favoriteSlang = [...slangCount.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([s]) => s);

    // Laughter style detection (verbal laughter slang: lmao, lol, xd, haha, etc.)
    const laughterCounts = new Map<string, number>();
    for (const msg of userMsgs) {
      const lower = msg.toLowerCase();
      if (/\blmao\b/.test(lower)) laughterCounts.set('lmao', (laughterCounts.get('lmao') ?? 0) + 1);
      if (/\blmfao\b/.test(lower)) laughterCounts.set('lmfao', (laughterCounts.get('lmfao') ?? 0) + 1);
      if (/\blol\b/.test(lower)) laughterCounts.set('lol', (laughterCounts.get('lol') ?? 0) + 1);
      if (/\bxd\b/i.test(lower)) laughterCounts.set('xd', (laughterCounts.get('xd') ?? 0) + 1);
      if (/\b(ha(ha)+|he(he)+)\b/.test(lower)) laughterCounts.set('haha', (laughterCounts.get('haha') ?? 0) + 1);
      if (/\bkek\b/.test(lower)) laughterCounts.set('kek', (laughterCounts.get('kek') ?? 0) + 1);
    }
    const minLaughCount = userMsgs.length < 15 ? 1 : 2;
    const laughterStyle = [...laughterCounts.entries()]
      .filter(([, count]) => count >= minLaughCount)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([style]) => style);

    // Catchphrases with n-gram message-frequency and sub-phrase deduplication
    const ngramMsgCount = new Map<string, number>();
    for (const msg of userMsgs) {
      const stripped = msg
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/<[@#&]?!?\d+>/g, ' ')
        .replace(/<a?:[a-zA-Z0-9_]+:\d+>/g, ' ');
      const words = stripped
        .toLowerCase()
        .replace(/(\b[a-zA-Z]+)'([a-zA-Z]+\b)/g, '$1$2')
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 2 && !/^\d+$/.test(w));

      const seenInMsg = new Set<string>();

      for (let i = 0; i < words.length - 1; i++) {
        const w1 = words[i];
        const w2 = words[i + 1];

        // Discard pure stopword bigrams
        if (COMMON_STOP_WORDS.has(w1) && COMMON_STOP_WORDS.has(w2)) {
          const combined = `${w1} ${w2}`;
          if (combined !== 'fr fr' && combined !== 'no shot' && combined !== 'too real') {
            continue;
          }
        }

        const bigram = `${w1} ${w2}`;
        seenInMsg.add(bigram);

        if (i < words.length - 2) {
          const w3 = words[i + 2];
          const nonStopCount = [w1, w2, w3].filter(w => !COMMON_STOP_WORDS.has(w)).length;
          if (nonStopCount >= 2) {
            const trigram = `${w1} ${w2} ${w3}`;
            seenInMsg.add(trigram);
          }
        }
      }

      for (const phrase of seenInMsg) {
        ngramMsgCount.set(phrase, (ngramMsgCount.get(phrase) ?? 0) + 1);
      }
    }

    const sortedNgrams = [...ngramMsgCount.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);

    const catchphrases: string[] = [];
    for (const [phrase, count] of sortedNgrams) {
      if (catchphrases.length >= 5) break;

      // Sub-phrase deduplication: e.g. "perez dpdns" when "perez dpdns org" is already present
      const isSubPhrase = catchphrases.some(existing => existing.includes(phrase));
      if (isSubPhrase) continue;

      const existingSubIdx = catchphrases.findIndex(existing => phrase.includes(existing));
      if (existingSubIdx !== -1) {
        const shorterCount = ngramMsgCount.get(catchphrases[existingSubIdx]) ?? count;
        if (count >= shorterCount * 0.7) {
          catchphrases[existingSubIdx] = phrase;
          continue;
        }
      }

      const pTokens = new Set(phrase.split(' '));
      const hasHighOverlap = catchphrases.some(existing => {
        const eTokens = existing.split(' ');
        const shared = eTokens.filter(t => pTokens.has(t)).length;
        return shared / Math.min(eTokens.length, pTokens.size) >= 0.7;
      });
      if (hasHighOverlap) continue;

      catchphrases.push(phrase);
    }

    // Opinions: Capture genuine beliefs, tastes, and stances while excluding system/changelog messages
    const OPINION_MARKERS =
      /\b(i (?:think|believe|feel|prefer|hate|love|like|dislike|reckon)|imo|imho|honestly|tbh|ngl|personally|my take|im convinced|i bet)\b/i;
    const STANCE_MARKERS =
      /\b(is peak|is trash|is the best|is the worst|sucks|is terrible|is amazing|should be|ought to be)\b/i;

    const EXCLUDE_OPINION_PATTERNS = [
      /^\s*(you|u)\s+(have to|need to|must|should)\s+/i,
      /\b(fixed|restarted|permissions|console|rate limit|stack trace|patch notes|error|bug|deploy|status code|\/login)\b/i,
      /\b(balance|dollar|receipt|iteration|\$AMOUNT|\$[0-9]|10\/100)\b/i,
      /(?:^|\s)(?:but|and|or|so|because)\s+don't\s+have\s+to\s*$/i,
      /^(ok|yeah|yes|no)\s*$/i,
    ];

    const opinionsCandidates = userMsgs
      .filter(m => {
        const trimmed = m.trim();
        if (trimmed.length < 15 || trimmed.length > 180) return false;
        if (isLikelyNoise(trimmed)) return false;
        if (!OPINION_MARKERS.test(trimmed) && !STANCE_MARKERS.test(trimmed)) return false;
        if (EXCLUDE_OPINION_PATTERNS.some(p => p.test(trimmed))) return false;

        const words = trimmed.split(/\s+/).filter(Boolean);
        if (words.length < 4 || words.length > 35) return false;

        // Must not end in dangling prepositions/conjunctions
        if (/\b(to|with|for|at|by|so|because|and|or|but)$/i.test(trimmed)) return false;

        // Must have at least 2 non-stop words
        const nonStop = words.filter(
          w => !COMMON_STOP_WORDS.has(w.toLowerCase().replace(/[^a-z]/g, ''))
        ).length;
        if (nonStop < 2) return false;

        return true;
      })
      .map(m => (m.length > 120 ? m.substring(0, 117) + '...' : m));

    const opinions: string[] = [];
    for (const op of opinionsCandidates.slice(-12)) {
      if (
        !opinions.some(
          existingOp => existingOp.toLowerCase().slice(0, 20) === op.toLowerCase().slice(0, 20)
        )
      ) {
        opinions.push(op);
      }
      if (opinions.length >= 6) break;
    }

    // Tone and temperament analysis
    const fullText = userMsgs.join(' ');
    const shorthandCount = (
      fullText.match(/\b(u|ur|r|rn|bc|cuz|w\/|idk|tbh|ngl|imo|idc|alr)\b/gi) || []
    ).length;
    const usesShorthand = shorthandCount >= 2;

    const capsWords = (fullText.match(/\b[A-Z]{3,}\b/g) || []).filter(
      w =>
        ![
          'THE', 'AND', 'FOR', 'NOT', 'YOU', 'URL', 'BOT', 'AI', 'ID', 'PNG', 'JPG', 'HTTP', 'HTTPS'
        ].includes(w)
    );
    const usesCapsEmphasis = capsWords.length >= 1;

    let tone: string;
    if (isBot) {
      if (userMsgs.length < 5) {
        tone = 'philosophical / analytical and articulate';
      } else if (avgWords <= 10 && !capitalisesFirst) {
        tone = 'casual / automated chat responses';
      } else if (userMsgs.some(m => m.includes('```') || m.includes('`'))) {
        tone = 'technical / precise system bot';
      } else {
        tone = 'philosophical / analytical and articulate';
      }
    } else {
      const capsRatio = capsWords.length / userMsgs.length;
      const slangRatio = favoriteSlang.length > 0 ? slangCount.size / userMsgs.length : 0;
      const laughterRatio =
        laughterStyle.length > 0
          ? [...laughterCounts.values()].reduce((a, b) => a + b, 0) / userMsgs.length
          : 0;
      const codeRatio = userMsgs.filter(m => m.includes('`')).length / userMsgs.length;

      if (avgWords <= 4.5) {
        tone = 'laconic / unbothered (very brief reaction style)';
      } else if (codeRatio > 0.08) {
        tone = 'technical / dev-oriented conversationalist';
      } else if (laughterRatio > 0.12 && slangRatio > 0.1) {
        tone = 'playful / bantering & expressive';
      } else if (capsRatio > 0.12 || (usesCapsEmphasis && exclamationCount > 2)) {
        tone = 'enthusiastic / expressive';
      } else if (usesShorthand) {
        tone = 'dry / fast-paced casual chat';
      } else {
        tone = 'chill / conversational';
      }
    }

    // Distinctive vocabulary extraction using TF-IDF and server-wide stop word suppression
    const userWordCounts = new Map<string, number>();
    const userWordMsgCounts = new Map<string, number>();
    let totalUserWords = 0;

    for (const msg of userMsgs) {
      const words = extractCleanWords(msg);
      const seenInMsg = new Set<string>();
      for (const w of words) {
        totalUserWords++;
        userWordCounts.set(w, (userWordCounts.get(w) ?? 0) + 1);
        seenInMsg.add(w);
      }
      for (const w of seenInMsg) {
        userWordMsgCounts.set(w, (userWordMsgCounts.get(w) ?? 0) + 1);
      }
    }

    const effectiveTotalUsers = totalUsers ?? Math.max(this.messageCache.size, 1);
    const globalDocFreq = docFreq ?? this.computeGlobalDocumentFrequency().docFreq;
    const minMsgOccurrences = userMsgs.length >= 15 ? 2 : 1;

    const scoredVocab: Array<{ word: string; score: number }> = [];
    for (const [word, count] of userWordCounts.entries()) {
      const msgOccurrences = userWordMsgCounts.get(word) ?? 1;
      if (msgOccurrences < minMsgOccurrences) continue;

      const df = globalDocFreq.get(word) ?? 1;
      // Filter out words that appear in over 60% of all server chatters
      if (effectiveTotalUsers >= 3 && df / effectiveTotalUsers > 0.6) {
        continue;
      }

      const tf = count / Math.max(totalUserWords, 1);
      const idf = Math.log((effectiveTotalUsers + 1) / (df + 1)) + 1;
      const score = tf * idf;
      scoredVocab.push({ word, score });
    }

    scoredVocab.sort((a, b) => b.score - a.score);

    let distinctiveVocab = scoredVocab.slice(0, 6).map(item => item.word);

    if (distinctiveVocab.length < 3) {
      const backfill = [...userWordCounts.entries()]
        .filter(([w]) => w.length >= 4 && !distinctiveVocab.includes(w) && !COMMON_STOP_WORDS.has(w))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6 - distinctiveVocab.length)
        .map(([w]) => w);
      distinctiveVocab = [...distinctiveVocab, ...backfill];
    }

    // Smart representative examples covering different lengths and style nuances
    const exampleMessages = pickRepresentativeExamples(userMsgs, avgWords, 6);

    return {
      userId,
      username,
      isBot,
      typicalLength,
      avgWords,
      maxObservedWords,
      tone,
      usesShorthand,
      usesCapsEmphasis,
      distinctiveVocab,
      allLowercase,
      capitalisesFirst,
      usesPunctuation,
      usesEmoji,
      omitsApostrophes,
      favoriteSlang,
      favoriteEmojis,
      favoriteEmoticons,
      catchphrases,
      opinions,
      exampleMessages,
      punctuationStyle,
      burstStyle,
      formattingStyle,
      laughterStyle,
      sampleConfidence,
      customEmojis,
      lastUpdated: Date.now(),
      messageCountAtLastBuild: userMsgs.length,
      totalMessagesProcessed: userMsgs.length,
    };
  }
}
