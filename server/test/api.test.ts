import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Repo, normalizeText } from '../src/repo.ts';
import { createApp, isAllowedOrigin } from '../src/app.ts';
import { apiBase, formatDirection, inferKind, normalize, parseJson, replyText, type DirectionSetting, type Enricher, type ModelLister } from '../src/llm.ts';

const fakeEnrich: Enricher = async (text, sentence) =>
  normalize({ lemma: text.replace(/ing$/, ''), meaning: `义:${sentence.length}`, translation: '译文' }, text);

const fakeModels = async () => [
  { id: 'claude/a', name: 'A', provider: 'claude', contextWindow: 1000, reasoning: true },
  { id: 'codex/b', name: 'B', provider: 'codex', contextWindow: null, reasoning: false },
];

async function start(enrich: Enricher = fakeEnrich, listModels: ModelLister = fakeModels) {
  const repo = new Repo(openDb(':memory:'));
  const server = createApp(repo, {
    enrich,
    listModels,
    defaultModel: 'claude/a',
    defaultConnection: { baseUrl: 'http://127.0.0.1:3425/v1', apiKey: '', format: 'openai' },
  }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  return { repo, call, close: () => server.close() };
}

test('normalizeText strips punctuation and case', () => {
  assert.equal(normalizeText('  "Running," '), 'running');
  assert.equal(normalizeText('Take   into account.'), 'take into account');
});

test('parseJson tolerates fenced output', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
});

test('capture, dedupe and enrich per context', async () => {
  const { call, close } = await start();
  try {
    const first = await call('POST', '/api/entries', { text: 'Running', sentence: 'He is running fast.', url: 'https://a' });
    assert.equal(first.status, 201);
    assert.equal(first.body.entry.lemma, 'Runn');
    assert.equal(first.body.entry.enrich_status, 'done');
    assert.equal(first.body.context.translation, '译文');

    const again = await call('POST', '/api/entries', { text: 'running.', sentence: 'Running a company is hard.' });
    assert.equal(again.status, 200);
    assert.equal(again.body.entry.id, first.body.entry.id);

    const dup = await call('POST', '/api/entries', { text: 'running', sentence: 'He is running fast.' });
    assert.equal(dup.body.context.id, first.body.context.id);

    const detail = await call('GET', `/api/entries/${first.body.entry.id}`);
    assert.equal(detail.body.contexts.length, 2);

    const list = await call('GET', '/api/entries?q=runn');
    assert.equal(list.body.total, 1);
    assert.equal(list.body.items[0].context_count, 2);

    await call('PATCH', `/api/entries/${first.body.entry.id}`, { notes: 'hi' });
    assert.equal((await call('GET', `/api/entries/${first.body.entry.id}`)).body.entry.notes, 'hi');

    assert.equal((await call('DELETE', `/api/entries/${first.body.entry.id}`)).status, 204);
    assert.equal((await call('GET', '/api/entries')).body.total, 0);
  } finally {
    close();
  }
});

test('enrichment failure still saves the entry', async () => {
  const { call, close } = await start(async () => {
    throw new Error('offline');
  });
  try {
    const res = await call('POST', '/api/entries', { text: 'serendipity', sentence: 'Pure serendipity.' });
    assert.equal(res.status, 201);
    assert.equal(res.body.entry.enrich_status, 'error');
    assert.match(res.body.entry.enrich_error, /offline/);
  } finally {
    close();
  }
});

test('review queue and grading', async () => {
  const { call, repo, close } = await start();
  try {
    const { body } = await call('POST', '/api/entries', { text: 'ephemeral', sentence: 'Fame is ephemeral.' });
    const id = body.entry.id;
    assert.equal((await call('GET', '/api/review/queue')).body.items.length, 0, 'not due until first interval passes');

    repo.db.prepare('UPDATE reviews SET due_at = 0 WHERE entry_id = ?').run(id);
    const queue = await call('GET', '/api/review/queue');
    assert.equal(queue.body.items.length, 1);
    assert.equal(queue.body.items[0].contexts[0].sentence, 'Fame is ephemeral.');
    assert.ok(queue.body.items[0].preview.good > queue.body.items[0].preview.again);

    assert.equal((await call('POST', `/api/review/${id}`, { grade: 'nope' })).status, 400);
    const graded = await call('POST', `/api/review/${id}`, { grade: 'good' });
    assert.equal(graded.body.review.stage, 1);
    assert.equal((await call('GET', '/api/review/queue')).body.items.length, 0);

    const stats = (await call('GET', '/api/review/stats')).body;
    assert.equal(stats.total, 1);
    assert.equal(stats.reviewedToday, 1);
    assert.equal(stats.forecast.length, 7);
    assert.equal((await call('GET', `/api/entries/${id}`)).body.review.stage, 1);
  } finally {
    close();
  }
});

test('model selection is persisted and used for enrichment', async () => {
  const used: string[] = [];
  const { call, close } = await start(async (text, sentence, opts) => {
    used.push(opts.model);
    return fakeEnrich(text, sentence, opts);
  });
  try {
    assert.equal((await call('GET', '/api/settings')).body.model, 'claude/a');
    assert.equal((await call('GET', '/api/models')).body.items.length, 2);
    assert.equal((await call('PUT', '/api/settings', { model: '' })).status, 400);
    assert.equal((await call('PUT', '/api/settings', { model: 'codex/b' })).body.model, 'codex/b');

    const { body } = await call('POST', '/api/entries', { text: 'lucid', sentence: 'A lucid explanation.' });
    assert.equal(body.entry.enrich_model, 'codex/b');
    const t = await call('POST', '/api/models/test', { model: 'claude/a' });
    assert.equal(t.body.ok, true);
    assert.deepEqual(used, ['codex/b', 'claude/a']);
  } finally {
    close();
  }
});

const lemmaEnrich: Enricher = async (text, sentence) => {
  const lemmas: Record<string, string> = { running: 'run', ran: 'run', runs: 'run', run: 'run', walked: 'walk' };
  return normalize({ lemma: lemmas[text.toLowerCase()] ?? text, meaning: `m:${sentence}` }, text);
};

test('captures sharing a lemma aggregate into one entry', async () => {
  const { call, close } = await start(lemmaEnrich);
  try {
    const a = await call('POST', '/api/entries', { text: 'running', sentence: 'She is running.' });
    assert.equal(a.status, 201);
    const b = await call('POST', '/api/entries', { text: 'ran', sentence: 'He ran home.' });
    assert.equal(b.status, 200);
    assert.equal(b.body.merged, true);
    assert.equal(b.body.entry.id, a.body.entry.id);
    assert.deepEqual(b.body.entry.forms, ['running', 'ran']);
    assert.equal(b.body.context.form, 'ran');

    // A known form now resolves directly, without creating a throwaway entry.
    const c = await call('POST', '/api/entries', { text: 'Ran', sentence: 'They ran out of time.' });
    assert.equal(c.body.entry.id, a.body.entry.id);
    assert.equal(c.body.merged, false);

    const list = await call('GET', '/api/entries');
    assert.equal(list.body.total, 1);
    assert.equal(list.body.items[0].context_count, 3);
    assert.equal((await call('GET', '/api/entries?q=ran')).body.total, 1);
    assert.equal((await call('GET', '/api/review/stats')).body.total, 1);
  } finally {
    close();
  }
});

test('manual merge and startup aggregation', async () => {
  const { call, repo, close } = await start(lemmaEnrich);
  try {
    const walk = await call('POST', '/api/entries', { text: 'walked', sentence: 'We walked.' });
    const stroll = await call('POST', '/api/entries', { text: 'stroll', sentence: 'A stroll.' });
    await call('PATCH', `/api/entries/${stroll.body.entry.id}`, { notes: 'slow walk' });
    const merged = await call('POST', `/api/entries/${stroll.body.entry.id}/merge`, { into: walk.body.entry.id });
    assert.deepEqual(merged.body.entry.forms, ['walked', 'stroll']);
    assert.equal(merged.body.contexts.length, 2);
    assert.equal(merged.body.entry.notes, 'slow walk');
    assert.equal((await call('GET', `/api/entries/${stroll.body.entry.id}`)).status, 404);

    // Legacy duplicates (created before aggregation existed) fold on startup.
    const x = repo.capture({ text: 'runs', sentence: 'It runs.' });
    const y = repo.capture({ text: 'run', sentence: 'Run!' });
    repo.db.prepare("UPDATE entries SET lemma = 'run' WHERE id IN (?, ?)").run(x.entry.id, y.entry.id);
    assert.equal(repo.aggregateByLemma(), 1);
    assert.deepEqual(repo.getEntry(x.entry.id)!.forms, ['runs', 'run']);
  } finally {
    close();
  }
});

test('only the app and the extension may call the API', async () => {
  assert.equal(isAllowedOrigin('chrome-extension://miconkhgngaibdmhchhlggolmdogoeik'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:5178'), true);
  assert.equal(isAllowedOrigin('http://localhost:5173'), true);
  assert.equal(isAllowedOrigin('https://evil.example'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1.evil.example'), false);
  assert.equal(isAllowedOrigin('https://my.site', ['https://my.site']), true);

  const { call, close } = await start();
  try {
    const evil = await call('GET', '/api/entries', undefined, { origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    const ext = await call('GET', '/api/entries', undefined, { origin: 'chrome-extension://abc' });
    assert.equal(ext.status, 200);
    const preflight = await call('OPTIONS', '/api/entries', undefined, { origin: 'http://localhost:5173' });
    assert.equal(preflight.status, 204);
  } finally {
    close();
  }
});

test('custom service URL and API key', async () => {
  const seen: { baseUrl: string; apiKey: string }[] = [];
  const lister: ModelLister = async (conn) => {
    seen.push({ baseUrl: conn.baseUrl, apiKey: conn.apiKey });
    if (conn.apiKey === 'bad') throw new Error('HTTP 401: invalid key');
    return fakeModels();
  };
  const used: string[] = [];
  const { call, close } = await start(async (text, sentence, opts) => {
    used.push(`${opts.baseUrl}|${opts.apiKey}`);
    return fakeEnrich(text, sentence, opts);
  }, lister);
  try {
    let s = (await call('GET', '/api/settings')).body;
    assert.equal(s.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(s.apiKeySet, false);

    assert.equal((await call('PUT', '/api/settings', { baseUrl: 'ftp://x' })).status, 400);
    s = (await call('PUT', '/api/settings', { baseUrl: 'https://api.example.com/v1/', apiKey: 'sk-secret-1234' })).body;
    assert.equal(s.baseUrl, 'https://api.example.com/v1');
    assert.equal(s.apiKeyHint, '••••1234');
    assert.ok(!JSON.stringify(s).includes('sk-secret'), 'key never returned');

    await call('POST', '/api/entries', { text: 'lucid', sentence: 'A lucid answer.' });
    assert.deepEqual(used, ['https://api.example.com/v1|sk-secret-1234']);

    // Testing unsaved values, and falling back to the saved key when none is given.
    assert.equal((await call('POST', '/api/connection/test', { apiKey: 'bad' })).body.ok, false);
    const ok = (await call('POST', '/api/connection/test', { baseUrl: 'http://other/v1' })).body;
    assert.equal(ok.ok, true);
    assert.deepEqual(seen.at(-1), { baseUrl: 'http://other/v1', apiKey: 'sk-secret-1234' });

    s = (await call('PUT', '/api/settings', { baseUrl: '', apiKey: '' })).body;
    assert.equal(s.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(s.apiKeySet, false);
  } finally {
    close();
  }
});

test('reply text is read from each API format', () => {
  assert.equal(replyText('openai', { choices: [{ message: { content: 'a' } }] }), 'a');
  assert.equal(replyText('codex', { output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: 'b' }] }] }), 'b');
  assert.equal(replyText('codex', { output_text: 'b2' }), 'b2');
  assert.equal(replyText('claude', { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'c' }] }), 'c');
  assert.equal(apiBase('https://api.anthropic.com/'), 'https://api.anthropic.com/v1');
  assert.equal(apiBase('http://127.0.0.1:3425/v1/'), 'http://127.0.0.1:3425/v1');
});

test('API format is a setting passed to enrichment', async () => {
  const formats: string[] = [];
  const { call, close } = await start(async (text, sentence, opts) => {
    formats.push(opts.format);
    return fakeEnrich(text, sentence, opts);
  });
  try {
    assert.equal((await call('GET', '/api/settings')).body.format, 'openai');
    assert.equal((await call('PUT', '/api/settings', { format: 'gemini' })).status, 400);
    assert.equal((await call('PUT', '/api/settings', { format: 'claude' })).body.format, 'claude');
    await call('POST', '/api/entries', { text: 'terse', sentence: 'A terse reply.' });
    assert.deepEqual(formats, ['claude']);
  } finally {
    close();
  }
});

test('model list and model test follow the unsaved connection', async () => {
  const lister: ModelLister = async (conn) =>
    conn.format === 'claude' ? [{ id: 'claude-x', name: 'X', provider: 'claude', contextWindow: null, reasoning: false }] : fakeModels();
  const calls: string[] = [];
  const { call, close } = await start(async (text, sentence, opts) => {
    calls.push(`${opts.format}|${opts.baseUrl}|${opts.model}`);
    return fakeEnrich(text, sentence, opts);
  }, lister);
  try {
    const draft = (await call('POST', '/api/connection/test', { format: 'claude' })).body;
    assert.deepEqual(draft.items.map((m: { id: string }) => m.id), ['claude-x']);
    assert.equal((await call('GET', '/api/settings')).body.format, 'openai', 'listing does not save');

    await call('POST', '/api/models/test', { model: 'claude-x', format: 'claude', baseUrl: 'http://other/v1' });
    assert.deepEqual(calls, ['claude|http://other/v1|claude-x']);

    // Connection and model are saved together.
    const s = (await call('PUT', '/api/settings', { format: 'claude', baseUrl: 'http://other/v1', model: 'claude-x' })).body;
    assert.deepEqual([s.format, s.baseUrl, s.model], ['claude', 'http://other/v1', 'claude-x']);
  } finally {
    close();
  }
});

test('inferKind, normalizeText Chinese punctuation, and formatDirection', () => {
  assert.equal(inferKind('serendipity'), 'word');
  assert.equal(inferKind('take into account'), 'phrase');
  assert.equal(inferKind('画龙点睛'), 'phrase');
  assert.equal(inferKind('not so much [A] as [B]'), 'expression');
  assert.equal(inferKind('No pain, no gain.'), 'expression');
  assert.equal(inferKind('与其等待，不如行动'), 'expression');
  assert.equal(inferKind('It takes courage to grow up and become who you really are.'), 'expression');

  assert.equal(normalizeText('「画龙点睛」！'), '画龙点睛');
  assert.equal(normalizeText('（与其等待，不如行动。）'), '与其等待，不如行动');

  assert.equal(formatDirection({ presets: [], custom: '  ' }), '');
  const dirPrompt = formatDirection({ presets: ['quotes', 'unknown-id'], custom: '多保留地道短句' });
  assert.match(dirPrompt, /金句与洞察/);
  assert.match(dirPrompt, /多保留地道短句/);
});

test('three kinds, 1000-char limit, pattern/related resolution, and expression non-merge', async () => {
  const { call, repo, close } = await start(async (text, sentence, opts) => {
    if (text.includes('not so much')) {
      return normalize(
        {
          kind: 'expression',
          lemma: text,
          pattern: 'not so much [A] as [B]',
          meaning: '与其说是 A，不如说是 B',
          related: [
            { text: 'for the sake of', pattern: 'for the sake of [sth]', meaning: '为了……起见', kind: 'phrase' },
            { text: text, meaning: 'self duplicate should be dropped', kind: 'expression' },
          ],
        },
        text,
        opts.kindHint,
      );
    }
    return normalize(
      {
        kind: opts.kindHint ?? inferKind(text),
        lemma: text,
        pattern: text === 'for the sake of' ? 'for the sake of [sth]' : '',
        meaning: `含义:${sentence}`,
        related: [{ text: 'for the sake of', meaning: '为了……起见', kind: 'phrase' }],
      },
      text,
      opts.kindHint,
    );
  });

  try {
    const longExpr = 'a '.repeat(450).trim();
    assert.equal(longExpr.length < 1000, true);
    assert.equal((await call('POST', '/api/entries', { text: longExpr, sentence: '' })).status, 201);
    assert.equal((await call('POST', '/api/entries', { text: 'x'.repeat(1001), sentence: '' })).status, 400);

    const expr1 = await call('POST', '/api/entries', {
      text: 'It is not so much talent as persistence.',
      sentence: 'It is not so much talent as persistence.',
    });
    assert.equal(expr1.status, 201);
    assert.equal(expr1.body.entry.kind, 'expression');
    assert.equal(expr1.body.entry.pattern, 'not so much [A] as [B]');
    assert.equal(expr1.body.entry.related.length, 1);
    assert.equal(expr1.body.entry.related[0].savedEntryId, null);

    // Another expression sharing lemma must NOT auto-merge.
    const expr2 = await call('POST', '/api/entries', {
      text: 'Not so much speed as clarity matters here.',
      sentence: '',
      kind: 'expression',
    });
    assert.equal(expr2.status, 201);
    assert.equal(expr2.body.merged, false);
    assert.notEqual(expr2.body.entry.id, expr1.body.entry.id);

    // Force same lemma on two expression rows and verify aggregateByLemma skips expressions.
    repo.db.prepare("UPDATE entries SET lemma = 'shared-expr' WHERE id IN (?, ?)").run(expr1.body.entry.id, expr2.body.entry.id);
    assert.equal(repo.aggregateByLemma(), 0);

    // Save the related phrase; subsequent detail fetch resolves savedEntryId.
    const relPhrase = await call('POST', '/api/entries', {
      text: 'for the sake of',
      sentence: 'Do it for the sake of clarity.',
      kind: 'phrase',
    });
    assert.equal(relPhrase.status, 201);

    const detail = await call('GET', `/api/entries/${expr1.body.entry.id}`);
    assert.equal(detail.body.entry.related[0].savedEntryId, relPhrase.body.entry.id);

    // PATCH updates kind and pattern, rejects invalid kind.
    assert.equal((await call('PATCH', `/api/entries/${relPhrase.body.entry.id}`, { kind: 'bogus' })).status, 400);
    const patched = await call('PATCH', `/api/entries/${relPhrase.body.entry.id}`, {
      kind: 'expression',
      pattern: 'for the sake of [N]',
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.entry.kind, 'expression');
    assert.equal(patched.body.entry.pattern, 'for the sake of [N]');

    // Search covers pattern, notes, and Chinese text.
    await call('PATCH', `/api/entries/${relPhrase.body.entry.id}`, { notes: '书面连接词' });
    assert.equal((await call('GET', '/api/entries?q=sake%20of%20%5BN%5D')).body.total, 1);
    assert.equal((await call('GET', '/api/entries?q=书面连接词')).body.total, 1);
    assert.equal((await call('GET', '/api/entries?kind=expression')).body.total >= 2, true);
  } finally {
    close();
  }
});

test('direction setting persists and propagates to enricher', async () => {
  const seenDirections: (DirectionSetting | undefined)[] = [];
  const { call, close } = await start(async (text, sentence, opts) => {
    seenDirections.push(opts.direction);
    return fakeEnrich(text, sentence, opts);
  });
  try {
    const initial = (await call('GET', '/api/settings')).body;
    assert.deepEqual(initial.direction, { presets: [], custom: '' });
    assert.ok(initial.directionPresets.length >= 4);

    assert.equal((await call('PUT', '/api/settings', { direction: { presets: ['quotes'], custom: 'x'.repeat(501) } })).status, 400);
    assert.equal((await call('PUT', '/api/settings', { direction: 'bad' })).status, 400);

    const saved = (
      await call('PUT', '/api/settings', {
        direction: { presets: ['quotes', 'tech', 'invalid'], custom: '  偏重架构金句  ' },
      })
    ).body;
    assert.deepEqual(saved.direction, { presets: ['quotes', 'tech'], custom: '偏重架构金句' });

    await call('POST', '/api/entries', { text: 'trade-off', sentence: 'Every design is a trade-off.' });
    assert.deepEqual(seenDirections, [{ presets: ['quotes', 'tech'], custom: '偏重架构金句' }]);
  } finally {
    close();
  }
});

test('manual skipEnrich entry, Chinese dedupe, re-enrich, and review filter by kind', async () => {
  let enrichCalls = 0;
  const { call, repo, close } = await start(async (text, sentence, opts) => {
    enrichCalls++;
    return normalize(
      {
        kind: opts.kindHint ?? inferKind(text),
        lemma: text,
        meaning: `AI:${text}`,
        translation: sentence ? `译:${sentence}` : '',
        explanation: '语境解释',
      },
      text,
      opts.kindHint,
    );
  });
  try {
    const manual = await call('POST', '/api/entries', {
      text: '画龙点睛',
      sentence: '最后一段堪称画龙点睛。',
      kind: 'phrase',
      meaning: '在关键处加上一笔使整体生辉',
      pattern: '堪称画龙点睛',
      skipEnrich: true,
    });
    assert.equal(manual.status, 201);
    assert.equal(enrichCalls, 0);
    assert.equal(manual.body.entry.enrich_status, 'manual');
    assert.equal(manual.body.entry.meaning, '在关键处加上一笔使整体生辉');
    assert.equal(manual.body.context.meaning, '在关键处加上一笔使整体生辉');

    // Adding a second context with AI preserves the manual entry meaning while enriching the new context.
    const secondCtx = await call('POST', '/api/entries', {
      text: '「画龙点睛」',
      sentence: '这句话起到了画龙点睛的作用。',
    });
    assert.equal(secondCtx.status, 200);
    assert.equal(secondCtx.body.entry.id, manual.body.entry.id);
    assert.equal(secondCtx.body.entry.meaning, '在关键处加上一笔使整体生辉');
    assert.equal(secondCtx.body.entry.enrich_status, 'manual');
    assert.equal(secondCtx.body.context.meaning, 'AI:画龙点睛');
    assert.equal(enrichCalls, 1);

    // Explicit re-enrich updates the entry.
    const reEnriched = await call('POST', `/api/entries/${manual.body.entry.id}/enrich`);
    assert.equal(reEnriched.body.entry.enrich_status, 'done');
    assert.equal(reEnriched.body.entry.meaning, 'AI:画龙点睛');

    // Review queue filtering and dueByKind stats.
    await call('POST', '/api/entries', { text: 'lucid', sentence: 'A lucid note.', kind: 'word', skipEnrich: true });
    await call('POST', '/api/entries', { text: 'Less is more.', sentence: '', kind: 'expression', skipEnrich: true });
    repo.db.prepare('UPDATE reviews SET due_at = 0').run();

    const stats = (await call('GET', '/api/review/stats')).body;
    assert.deepEqual(stats.dueByKind, { word: 1, phrase: 1, expression: 1 });
    assert.equal((await call('GET', '/api/review/queue?kind=word')).body.items.length, 1);
    assert.equal((await call('GET', '/api/review/queue?kind=phrase')).body.items.length, 1);
    assert.equal((await call('GET', '/api/review/queue?kind=expression')).body.items.length, 1);
    assert.equal((await call('GET', '/api/review/queue')).body.items.length, 3);
  } finally {
    close();
  }
});
