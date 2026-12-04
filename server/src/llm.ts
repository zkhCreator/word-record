import { config } from './config.ts';

export type EntryKind = 'word' | 'phrase' | 'expression';
export const ENTRY_KINDS: EntryKind[] = ['word', 'phrase', 'expression'];

export interface RelatedItem {
  text: string;
  meaning: string;
  pattern?: string;
  kind?: EntryKind;
}

export interface DirectionPreset {
  id: string;
  label: string;
  desc: string;
  guidance: string;
}

export interface DirectionSetting {
  presets: string[];
  custom: string;
}

export const DIRECTION_PRESETS: DirectionPreset[] = [
  {
    id: 'spoken',
    label: '日常口语',
    desc: '偏重地道口语词组、习惯用语与对话例句',
    guidance: 'Emphasize natural spoken usage, conversational nuance, tone, and everyday spoken collocations/examples.',
  },
  {
    id: 'writing',
    label: '职场与写作',
    desc: '偏重精准书面表达、邮件汇报搭配与修辞句型',
    guidance: 'Emphasize concise professional phrasing, formal collocations, and reusable sentence patterns for writing and communication.',
  },
  {
    id: 'tech',
    label: '技术与产品',
    desc: '偏重技术阅读、文档表达与概念术语',
    guidance: 'Emphasize technical/product terminology, precise documentation phrasing, and engineering-context examples.',
  },
  {
    id: 'quotes',
    label: '金句与洞察',
    desc: '偏重提炼金句内核、句式骨架与可复用短句',
    guidance: 'Emphasize distilling the core takeaway, rhetorical/structural pattern with [...] slots, applicable situations, and extracting memorable sub-phrases.',
  },
  {
    id: 'bilingual',
    label: '中英通用表达',
    desc: '兼容中英文表达、成语俗语与跨语言好词好句',
    guidance: 'Handle both English and Chinese (or mixed) expressions naturally; for Chinese entries keep dictionary fields concise without forcing English definitions.',
  },
];

export function formatDirection(dir?: DirectionSetting): string {
  if (!dir) return '';
  const lines: string[] = [];
  for (const id of dir.presets ?? []) {
    const preset = DIRECTION_PRESETS.find((p) => p.id === id);
    if (preset) lines.push(`- ${preset.label}: ${preset.guidance}`);
  }
  const custom = typeof dir.custom === 'string' ? dir.custom.trim() : '';
  if (custom) lines.push(`- Custom focus: ${custom}`);
  if (!lines.length) return '';
  return `\nUser's preferred expression & learning direction (tailor explanation angle, examples, pattern extraction, and related phrases accordingly):\n${lines.join('\n')}`;
}

export function inferKind(text: string): EntryKind {
  const t = text.trim();
  const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = t.split(/\s+/).filter(Boolean).length;
  const inner = t.replace(/[,;:.!?，。！？；："'”’)\]]+$/, '');
  if (
    /\[[^\]]+\]|……|\.\.\./.test(t) ||
    /[,;:.!?，。！？；：]/.test(inner) ||
    words >= 6 ||
    cjk >= 12
  ) {
    return 'expression';
  }
  if (words >= 2 || cjk >= 4) return 'phrase';
  return 'word';
}

export interface Enrichment {
  kind: EntryKind;
  lemma: string;
  pattern: string;
  phonetic: string;
  pos: string;
  form_note: string;
  meaning: string;
  explanation: string;
  translation: string;
  definition_en: string;
  senses: { pos: string; meaning: string }[];
  examples: { en: string; zh: string }[];
  related: RelatedItem[];
}

/** Request/response shape of the model service. */
export type ApiFormat = 'openai' | 'codex' | 'claude';
export const API_FORMATS: ApiFormat[] = ['openai', 'codex', 'claude'];

/** Where and how to reach the model service (magpie by default). */
export interface Connection {
  baseUrl: string;
  apiKey: string;
  format: ApiFormat;
}

export interface CallOptions extends Connection {
  model: string;
  kindHint?: EntryKind;
  direction?: DirectionSetting;
}

export type Enricher = (text: string, sentence: string, opts: CallOptions) => Promise<Enrichment>;

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow: number | null;
  reasoning: boolean;
}

export type ModelLister = (conn: Connection) => Promise<ModelInfo[]>;

function headers(conn: Connection): Record<string, string> {
  if (conn.format === 'claude') {
    return { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(conn.apiKey ? { 'x-api-key': conn.apiKey } : {}) };
  }
  return { 'content-type': 'application/json', ...(conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}) };
}

/** A bare host (https://api.anthropic.com) gets the conventional /v1 prefix. */
export function apiBase(baseUrl: string) {
  const trimmed = baseUrl.replace(/\/+$/, '');
  try {
    return new URL(trimmed).pathname === '/' ? `${trimmed}/v1` : trimmed;
  } catch {
    return trimmed;
  }
}

/** fetch with network failures reported as "can't reach <url> (ECONNREFUSED)" instead of "fetch failed". */
async function call(url: string, init: RequestInit) {
  try {
    return await fetch(url, init);
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    if (e.name === 'TimeoutError') throw new Error(`请求超时：${url}`);
    throw new Error(`无法连接 ${url}（${e.cause?.code ?? e.cause?.message ?? e.message}）`);
  }
}

type Json = Record<string, any>;

/** One system + user turn, in whichever wire format the service speaks; returns the reply text. */
export async function complete(opts: CallOptions, system: string, user: string, maxTokens: number) {
  const { model, format } = opts;
  const base = apiBase(opts.baseUrl);
  const [path, body] =
    format === 'claude'
      ? ['/messages', { model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }]
      : format === 'codex'
        ? ['/responses', { model, instructions: system, input: user, max_output_tokens: maxTokens }]
        : ['/chat/completions', { model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }];
  const res = await call(base + path, {
    method: 'POST',
    signal: AbortSignal.timeout(config.magpie.timeoutMs),
    headers: headers(opts),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  return replyText(format, (await res.json()) as Json);
}

export function replyText(format: ApiFormat, body: Json): string {
  if (format === 'claude') {
    return (body.content ?? []).filter((c: Json) => c?.type === 'text').map((c: Json) => c.text).join('');
  }
  if (format === 'codex') {
    if (typeof body.output_text === 'string') return body.output_text;
    return (body.output ?? [])
      .flatMap((item: Json) => item?.content ?? [])
      .filter((c: Json) => c?.type === 'output_text')
      .map((c: Json) => c.text)
      .join('');
  }
  return body.choices?.[0]?.message?.content ?? '';
}

const SYSTEM_PROMPT = `You are a bilingual language & expression assistant for a Chinese-speaking learner.
The user captures English words, English phrases/collocations/idioms, English sentence patterns or full memorable sentences, as well as Chinese expressions, idioms, quotes, or technical terms.
Given the selected text and the sentence/context it appeared in, return ONLY a JSON object with these keys:
- "kind": "word" (single word), "phrase" (2-5 word collocation, phrasal verb, short idiom, or short Chinese phrase/idiom), or "expression" (sentence pattern/template, proverb, full sentence, quote, or technical concept/expression)
- "lemma": for an English word or inflected English phrase, the dictionary base form keeping ALL words and only un-inflecting them (e.g. "running" -> "run", "took into account" -> "take into account"); for "expression" or Chinese/non-English input, keep the selected text verbatim (never truncate or rewrite)
- "pattern": reusable fixed structure with replaceable slots in square brackets [...], e.g. "take [sth] into account", "not so much [A] as [B]", "与其 [A]，不如 [B]"; "" if not applicable
- "phonetic": IPA of the lemma wrapped in slashes, e.g. "/rʌn/"; "" for long phrases, expressions, or Chinese input
- "pos": abbreviated English part of speech (n. / v. / adj. / adv. / prep. / phr.), or brief Chinese tag (句型 / 习语 / 金句 / 术语 / 表达), or "" when not applicable
- "form_note": Chinese note on how the selected form relates to the lemma (e.g. "running 是 run 的现在分词"); "" if identical, expression, or Chinese input
- "meaning": concise Chinese core meaning or communicative intent IN THIS CONTEXT (used as the cue during active-output recall)
- "explanation": one Chinese sentence explaining why it means this here, or when/how to use this expression naturally
- "translation": natural Chinese translation of the whole English sentence; "" for Chinese input (or brief plain-language gloss if classical Chinese or jargon)
- "definition_en": short English learner's-dictionary definition or paraphrase for English entries; "" for Chinese input
- "senses": up to 4 common senses of a word or polysemous phrase, each {"pos": "...", "meaning": "中文释义"}; [] for expressions or Chinese quotes/terms
- "examples": 2 natural example sentences using this sense/pattern, each {"en": "...", "zh": "..."} (for Chinese entries, put the Chinese example in "en" and "" in "zh")
- "related": up to 4 items {"text": "...", "pattern": "...", "meaning": "中文释义", "kind": "phrase" | "expression" | "word"}:
  - for "word": 2-4 high-frequency collocations/phrases using this word;
  - for "expression" (or a full sentence): 2-4 notable sub-phrases, idioms, or keywords inside this expression/sentence worth remembering separately (never repeat the full selection itself);
  - for "phrase": 0-3 closely related variations or sub-phrases if genuinely helpful, else []
No markdown, no commentary.`;

export const llmEnricher: Enricher = async (text, sentence, opts) => {
  const sys = SYSTEM_PROMPT + formatDirection(opts.direction);
  const hintLine = opts.kindHint ? `\nPreferred kind: ${opts.kindHint}` : '';
  const content = await complete(opts, sys, `Selected: ${text}\nSentence: ${sentence || '(no context)'}${hintLine}`, 2500);
  return normalize(parseJson(content), text, opts.kindHint);
};

async function errorMessage(res: Response) {
  const raw = await res.text();
  try {
    const msg = JSON.parse(raw)?.error?.message;
    if (typeof msg === 'string') return `HTTP ${res.status}: ${msg.slice(0, 300)}`;
  } catch {}
  return `HTTP ${res.status}: ${raw.slice(0, 300)}`;
}

/** Text chat models the service exposes (image-generation and disabled entries are skipped). */
export const llmModels: ModelLister = async (conn) => {
  const url = `${apiBase(conn.baseUrl)}/models${conn.format === 'claude' ? '?limit=1000' : ''}`;
  const res = await call(url, { headers: headers(conn), signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(await errorMessage(res));
  const body = (await res.json()) as { data?: Json[] };
  return (body.data ?? [])
    .filter((m) => typeof m.id === 'string' && !/image|disabled/i.test(m.id))
    .map((m) => ({
      id: m.id,
      name: m.display_name || m.id,
      provider: m.owned_by || (m.id.includes('/') ? m.id.split('/')[0] : conn.format === 'claude' ? 'claude' : 'models'),
      contextWindow: typeof m.context_window === 'number' ? m.context_window : null,
      reasoning: m.reasoning === true,
    }));
};

export function parseJson(content: string): Record<string, unknown> {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`model returned no JSON: ${content.slice(0, 200)}`);
  return JSON.parse(content.slice(start, end + 1));
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

const normKey = (s: string) =>
  s
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’(\[「『（【]+|[\s"'“”‘’)\],.;:!?」』）】。，！？；：]+$/g, '')
    .toLowerCase();

export function normalize(raw: Record<string, unknown>, text: string, kindHint?: EntryKind): Enrichment {
  const list = <T>(v: unknown, map: (o: Record<string, unknown>) => T) =>
    Array.isArray(v) ? v.filter((o) => o && typeof o === 'object').map(map) : [];
  const kind = ENTRY_KINDS.includes(raw.kind as EntryKind) ? (raw.kind as EntryKind) : (kindHint ?? inferKind(text));
  const lemma = str(raw.lemma) || text.trim();
  const seen = new Set([normKey(text), normKey(lemma)].filter(Boolean));
  const related: RelatedItem[] = [];
  for (const item of Array.isArray(raw.related) ? raw.related : []) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const itemText = str(o.text);
    const key = normKey(itemText);
    if (!itemText || !key || seen.has(key)) continue;
    seen.add(key);
    const itemKind = ENTRY_KINDS.includes(o.kind as EntryKind) ? (o.kind as EntryKind) : 'phrase';
    const pattern = str(o.pattern);
    related.push({
      text: itemText,
      meaning: str(o.meaning),
      ...(pattern ? { pattern } : {}),
      kind: itemKind,
    });
    if (related.length >= 5) break;
  }
  return {
    kind,
    lemma,
    pattern: str(raw.pattern),
    phonetic: str(raw.phonetic),
    pos: str(raw.pos),
    form_note: str(raw.form_note),
    meaning: str(raw.meaning),
    explanation: str(raw.explanation),
    translation: str(raw.translation),
    definition_en: str(raw.definition_en),
    senses: list(raw.senses, (o) => ({ pos: str(o.pos), meaning: str(o.meaning) })).slice(0, 4),
    examples: list(raw.examples, (o) => ({ en: str(o.en), zh: str(o.zh) })).slice(0, 3),
    related,
  };
}
