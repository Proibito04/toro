export type StylePlatform = "whatsapp" | "telegram" | "email";

export type StyleRegister =
  | "casual_dm"
  | "casual_group"
  | "work_dm"
  | "work_group"
  | "email_informal"
  | "email_formal";

export type StyleScopeType = "global" | "register" | "conversation" | "contact";

export type StyleOrigin =
  | "db_harvest"
  | "whatsapp_export"
  | "telegram_export"
  | "imap_sent"
  | "email_export";

export type StyleLanguage = "it" | "en" | "mixed" | "unknown";

export const ALL_STYLE_REGISTERS: readonly StyleRegister[] = [
  "casual_dm",
  "casual_group",
  "work_dm",
  "work_group",
  "email_informal",
  "email_formal",
] as const;

export interface LinguisticMetrics {
  sampleCount: number;
  medianChars: number;
  p75Chars: number;
  medianWords: number;
  lowercaseStartRate: number;
  trailingPeriodRate: number;
  multiLineRate: number;
  exclamationRate: number;
  questionRate: number;
  ellipsisRate: number;
  emojiMessageRate: number;
  topEmojis: string[];
  commonOpeners: string[];
  commonClosers: string[];
  languageBreakdown: Record<StyleLanguage, number>;
}

export interface StyleExampleInput {
  platform: StylePlatform;
  register: StyleRegister;
  chatType?: "dm" | "group" | "email";
  conversationId?: string | null;
  contactId?: string | null;
  chatTitle?: string;
  contextText?: string;
  myReply: string;
  language?: StyleLanguage;
  origin: StyleOrigin;
  sentAt: string;
}

export interface StyleProfileView {
  id: string;
  scopeType: StyleScopeType;
  scopeId: string;
  profileText: string;
  metrics: LinguisticMetrics | null;
  sampleCount: number;
  manualOverride: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HumanizeInput {
  text: string;
  platform: StylePlatform;
  conversationId?: string | null;
  externalChatId?: string | null;
  chatTitle?: string | null;
  chatType?: string | null;
  recipient?: string | null;
  subject?: string | null;
  register?: StyleRegister;
  toneHint?: string | null;
  /** Optional variation hint used by the Telegram "Restyle" button to produce an alternative phrasing */
  variationHint?: string | null;
  /** Skip humanization and return the draft untouched */
  skip?: boolean;
}

export interface HumanizeResult {
  text: string;
  originalText: string;
  changed: boolean;
  skipped: boolean;
  platform: StylePlatform;
  register: StyleRegister;
  usedProfileScopes: string[];
  usedExampleCount: number;
  usedCorrectionCount: number;
  warning?: string;
}

export interface StyleStats {
  totalExamples: number;
  byPlatform: Record<string, number>;
  byRegister: Record<string, number>;
  byOrigin: Record<string, number>;
  profilesCount: number;
  profiles: Array<{
    scopeType: string;
    scopeId: string;
    sampleCount: number;
    manualOverride: boolean;
    hasProfileText: boolean;
    updatedAt: string;
  }>;
  correctionsCount: number;
  correctionsWithPreferenceCount: number;
}
