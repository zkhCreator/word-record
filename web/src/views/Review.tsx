import { useCallback, useEffect, useState } from 'react';
import { api, type EntryKind, type Grade, type ReviewItem, type ReviewStats } from '../api';
import { dayLabel, formatDue, formatInterval } from '../format';
import { Link } from '../router';
import { speak } from '../speak';
import { clozeMatch, Highlight, splitByTerms } from '../components/Highlight';
import { Pattern } from '../components/Pattern';
import { SpeakButton } from '../components/SpeakButton';

type ReviewMode = 'smart' | 'recognize' | 'produce';
type KindFilter = '' | EntryKind;

const MODE_STORAGE_KEY = 'wr:reviewMode';

const GRADE_BUTTONS: { grade: Grade; label: string; key: string }[] = [
  { grade: 'again', label: '忘了', key: '1' },
  { grade: 'hard', label: '模糊', key: '2' },
  { grade: 'good', label: '记得', key: '3' },
];

const KIND_FILTERS: { value: KindFilter; label: string }[] = [
  { value: '', label: '全部' },
  { value: 'word', label: '单词' },
  { value: 'phrase', label: '词组' },
  { value: 'expression', label: '表达' },
];

const MODE_OPTIONS: { value: ReviewMode; label: string; title: string }[] = [
  { value: 'smart', label: '智能', title: '智能：单词认读，词组与表达主动输出' },
  { value: 'recognize', label: '认读', title: '看英文/原文回想意思' },
  { value: 'produce', label: '输出', title: '看中文提示或原句填空，回想表达' },
];

const sameText = (a: string, b: string) =>
  a.trim().toLowerCase().replace(/[.,!?;:。，！？；："'”’]+$/g, '') ===
  b.trim().toLowerCase().replace(/[.,!?;:。，！？；："'”’]+$/g, '');

function readStoredMode(): ReviewMode {
  try {
    const v = localStorage.getItem(MODE_STORAGE_KEY);
    if (v === 'smart' || v === 'recognize' || v === 'produce') return v;
  } catch {}
  return 'smart';
}

function maskSpoiler(text: string, terms: (string | null | undefined)[]): string {
  return splitByTerms(text, terms)
    .map((p) => (p.match ? '______' : p.text))
    .join('');
}

function buildHint(headword: string, pattern?: string | null): string {
  const base = (pattern || headword).trim();
  return base
    .split(/(\[[^\]]+\])/g)
    .map((seg) => {
      if (seg.startsWith('[') && seg.endsWith(']') && seg.length > 2) return seg;
      let out = seg.replace(/[A-Za-z]+/g, (w) => (w.length <= 1 ? w : w[0] + '_'.repeat(Math.min(w.length - 1, 6))));
      out = out.replace(/[\u4e00-\u9fff]+/g, (run) =>
        [...run].map((ch, idx) => (idx === 0 || (run.length > 8 && idx % 5 === 0) ? ch : '＿')).join(''),
      );
      return out;
    })
    .join('');
}

export function Review({ onReviewed }: { onReviewed: () => void }) {
  const [kindFilter, setKindFilter] = useState<KindFilter>('');
  const [mode, setMode] = useState<ReviewMode>(readStoredMode);
  const [queue, setQueue] = useState<ReviewItem[] | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [hintShown, setHintShown] = useState(false);
  const [done, setDone] = useState(0);
  const [stats, setStats] = useState<ReviewStats | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadStats = useCallback(() => api.reviewStats().then(setStats, () => {}), []);

  useEffect(() => {
    let alive = true;
    setQueue(null);
    setRevealed(false);
    setHintShown(false);
    setDone(0);
    setError('');
    api.reviewQueue(kindFilter || undefined).then(
      (r) => alive && setQueue(r.items),
      (e) => alive && setError(e.message),
    );
    loadStats();
    return () => {
      alive = false;
    };
  }, [kindFilter, loadStats]);

  function changeMode(next: ReviewMode) {
    setMode(next);
    setHintShown(false);
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {}
  }

  const current = queue?.[0];
  const sessionTotal = done + (queue?.length ?? 0);

  const currentEntry = current?.entry;
  const currentCtx = current?.contexts[0];
  const currentTerms = currentEntry
    ? [currentCtx?.form, currentEntry.text, currentEntry.lemma, ...(currentEntry.forms ?? [])]
    : [];
  const wantProduce = currentEntry ? mode === 'produce' || (mode === 'smart' && currentEntry.kind !== 'word') : false;
  const promptMeaning = currentCtx?.meaning || currentEntry?.meaning || '';
  const clozeParts = currentCtx?.sentence ? clozeMatch(currentCtx.sentence, currentTerms) : null;
  const canProduce = wantProduce && Boolean(promptMeaning || currentCtx?.translation || clozeParts);
  const isProduce = canProduce;
  const fallbackRecognize = wantProduce && !canProduce;

  const grade = useCallback(
    async (g: Grade) => {
      if (!current || busy) return;
      setBusy(true);
      try {
        const { preview } = await api.grade(current.entry.id, g);
        setQueue((q) => {
          if (!q) return q;
          const [head, ...rest] = q;
          // A forgotten card comes back at the end of this session.
          return g === 'again' ? [...rest, { ...head, preview }] : rest;
        });
        if (g !== 'again') setDone((n) => n + 1);
        setRevealed(false);
        setHintShown(false);
        onReviewed();
        loadStats();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [current, busy, onReviewed, loadStats],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      if (!current) return;
      if (!revealed && (e.key === ' ' || e.key === 'Enter')) {
        e.preventDefault();
        setRevealed(true);
      } else if (!revealed && isProduce && e.key.toLowerCase() === 'h') {
        setHintShown(true);
      } else if (revealed) {
        const b = GRADE_BUTTONS.find((b) => b.key === e.key);
        if (b) grade(b.grade);
      }
      if (e.key.toLowerCase() === 's' && (revealed || !isProduce)) {
        speak(current.entry.lemma || current.entry.text);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, revealed, isProduce, grade]);

  const toolbar = (
    <div className="review-toolbar">
      <div className="review-filters" role="tablist" aria-label="按类型筛选">
        {KIND_FILTERS.map((f) => {
          const count = stats ? (f.value === '' ? stats.due : stats.dueByKind?.[f.value] ?? 0) : null;
          return (
            <button
              key={f.value || 'all'}
              role="tab"
              aria-selected={kindFilter === f.value}
              className={kindFilter === f.value ? 'on' : ''}
              onClick={() => setKindFilter(f.value)}
            >
              {f.label}
              {count !== null && count > 0 && <span className="pill-count">{count}</span>}
            </button>
          );
        })}
      </div>
      <div className="review-modes" role="radiogroup" aria-label="复习模式">
        {MODE_OPTIONS.map((m) => (
          <button
            key={m.value}
            role="radio"
            aria-checked={mode === m.value}
            className={mode === m.value ? 'on' : ''}
            onClick={() => changeMode(m.value)}
            title={m.title}
          >
            {m.label}
          </button>
        ))}
      </div>
    </div>
  );

  if (error) return <div className="review">{toolbar}<p className="error">{error}</p></div>;
  if (!queue) return <div className="review" aria-busy="true">{toolbar}</div>;

  if (!current) {
    const kindName = KIND_FILTERS.find((f) => f.value === kindFilter)?.label ?? '词条';
    return (
      <div className="review">
        {toolbar}
        <div className="review-done">
          <h1>
            {done > 0
              ? `这一轮复习完成了，共 ${done} 个`
              : kindFilter
                ? `现在没有待复习的${kindName}`
                : '现在没有需要复习的内容'}
          </h1>
          {stats && (
            <p className="faint">
              {kindFilter && stats.due > 0 ? (
                <>
                  其他类型还有 {stats.due} 条待复习。{' '}
                  <button type="button" className="link-btn inline" onClick={() => setKindFilter('')}>查看全部</button>
                </>
              ) : stats.nextDueAt ? (
                `下一次复习：${formatDue(stats.nextDueAt)}`
              ) : stats.total === 0 ? (
                '先去记录一些单词或表达吧。'
              ) : (
                ''
              )}
            </p>
          )}
          {stats && <Summary stats={stats} />}
          <Link to="/" className="btn">回到词库</Link>
        </div>
      </div>
    );
  }

  const entry = currentEntry!;
  const ctx = currentCtx;
  const headword = entry.lemma || entry.text;
  const terms = currentTerms;
  const wordClass = entry.kind === 'expression' || headword.length > 38 ? 'expr' : headword.length > 18 ? 'long' : '';
  const showSentence = Boolean(ctx?.sentence && !sameText(ctx.sentence, headword));

  return (
    <div className="review">
      {toolbar}

      <div className="review-progress" aria-label={`进度 ${done} / ${sessionTotal}`}>
        <div className="bar"><span style={{ width: `${(done / Math.max(sessionTotal, 1)) * 100}%` }} /></div>
        <span className="faint">{done} / {sessionTotal}</span>
      </div>

      <section className={`card ${revealed ? 'revealed' : ''}`} key={`${entry.id}-${current.review.reps}-${mode}`}>
        {isProduce && !revealed ? (
          <>
            {clozeParts ? (
              <>
                <span className="card-mode-tag">原句填空</span>
                <blockquote className="card-sentence">
                  {clozeParts.map((p, i) =>
                    p.match ? (
                      <span key={i} className="cloze-blank" aria-label="待填写表达">______</span>
                    ) : (
                      p.text
                    ),
                  )}
                </blockquote>
                {promptMeaning && <p className="card-prompt">{promptMeaning}</p>}
                {ctx?.translation && <p className="translation">{ctx.translation}</p>}
              </>
            ) : (
              <>
                <span className="card-mode-tag">回想表达</span>
                <p className="card-prompt-main">{promptMeaning || ctx?.translation}</p>
                {ctx?.explanation && <p className="card-clue">{maskSpoiler(ctx.explanation, terms)}</p>}
                {ctx?.translation && promptMeaning && ctx.translation !== promptMeaning && (
                  <p className="translation">{ctx.translation}</p>
                )}
              </>
            )}

            {hintShown ? (
              <p className="card-hint-box">{buildHint(headword, entry.pattern)}</p>
            ) : (
              <div className="card-hint-row">
                <button type="button" className="btn-hint" onClick={() => setHintShown(true)}>
                  提示 <kbd>H</kbd>
                </button>
              </div>
            )}
            <p className="card-hint faint">想好英文或原表达后，显示答案对照</p>
          </>
        ) : (
          <>
            <h1 className={`card-word ${wordClass}`}>{headword}</h1>
            {showSentence && (
              <blockquote className="card-sentence">
                <Highlight text={ctx!.sentence} terms={terms} />
              </blockquote>
            )}

            {revealed ? (
              <div className="answer">
                <div className="pron">
                  {entry.phonetic && <span className="ipa">{entry.phonetic}</span>}
                  <SpeakButton text={headword} />
                  {entry.pos && <span className="pos">{entry.pos}</span>}
                </div>
                {entry.pattern && (
                  <div className="pattern-box">
                    <span className="pattern-label">结构</span>
                    <Pattern text={entry.pattern} />
                  </div>
                )}
                <p className="meaning">{ctx?.meaning || entry.meaning || '（没有解析结果）'}</p>
                {ctx?.explanation && <p className="faint">{ctx.explanation}</p>}
                {ctx?.translation && <p className="translation">{ctx.translation}</p>}
                {entry.form_note && <p className="faint small">{entry.form_note}</p>}
                {entry.senses.length > 1 && (
                  <p className="other-senses">
                    {entry.senses.map((s, i) => (
                      <span key={i}><i>{s.pos}</i> {s.meaning}</span>
                    ))}
                  </p>
                )}
                <Link to={`/entry/${entry.id}`} className="card-link">查看完整词条</Link>
              </div>
            ) : (
              <p className="card-hint faint">
                {fallbackRecognize ? '暂无中文提示，已切为认读 — 回想它的意思' : '回想它在这句话里的意思'}
              </p>
            )}
          </>
        )}
      </section>

      <div className="review-actions">
        {revealed ? (
          GRADE_BUTTONS.map((b) => (
            <button key={b.grade} className={`grade grade-${b.grade}`} onClick={() => grade(b.grade)} disabled={busy}>
              <span className="grade-label">{b.label}</span>
              <span className="grade-next">{formatInterval(current.preview[b.grade])}后</span>
              <kbd>{b.key}</kbd>
            </button>
          ))
        ) : (
          <button className="reveal" onClick={() => setRevealed(true)}>
            {isProduce ? '显示答案' : '显示释义'} <kbd>空格</kbd>
          </button>
        )}
      </div>
    </div>
  );
}

function Summary({ stats }: { stats: ReviewStats }) {
  return (
    <div className="summary">
      <dl className="summary-figures">
        <div><dt>今天已复习</dt><dd>{stats.reviewedToday}</dd></div>
        <div><dt>已掌握</dt><dd>{stats.mastered}<small> / {stats.total}</small></dd></div>
      </dl>
      <table className="forecast">
        <caption>未来 7 天待复习</caption>
        <thead>
          <tr>{stats.forecast.map((f, i) => <th key={f.day} scope="col">{dayLabel(f.day, i)}</th>)}</tr>
        </thead>
        <tbody>
          <tr>{stats.forecast.map((f) => <td key={f.day} className={f.count ? '' : 'zero'}>{f.count}</td>)}</tr>
        </tbody>
      </table>
    </div>
  );
}
