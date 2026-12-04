import { useEffect, useState } from 'react';
import { api, type Context, type Entry, type EntryKind, type RelatedItem, type ReviewState } from '../api';
import { formatDue, hostname, shortDate } from '../format';
import { Link } from '../router';
import { Highlight, splitByTerms } from './Highlight';
import { Pattern } from './Pattern';
import { SpeakButton } from './SpeakButton';
import { MergeControl } from './MergeControl';

const KIND_LABELS: Record<EntryKind, string> = {
  word: '单词',
  phrase: '词组',
  expression: '表达',
};

const KIND_LIST: EntryKind[] = ['word', 'phrase', 'expression'];

const sameText = (a: string, b: string) =>
  a.trim().toLowerCase().replace(/[.,!?;:。，！？；："'”’]+$/g, '') ===
  b.trim().toLowerCase().replace(/[.,!?;:。，！？；："'”’]+$/g, '');

interface Props {
  id: number;
  onChanged: (entry: Entry) => void;
  onDeleted: (id: number) => void;
  onMerged: (sourceId: number, target: Entry) => void;
  onAddedRelated?: () => void;
}

export function EntryDetail({ id, onChanged, onDeleted, onMerged, onAddedRelated }: Props) {
  const [data, setData] = useState<{ entry: Entry; contexts: Context[]; review?: ReviewState } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState('');
  const [editing, setEditing] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [savingRel, setSavingRel] = useState<string | null>(null);
  const [draft, setDraft] = useState<{
    kind: EntryKind;
    lemma: string;
    pattern: string;
    meaning: string;
    pos: string;
    phonetic: string;
  }>({ kind: 'word', lemma: '', pattern: '', meaning: '', pos: '', phonetic: '' });

  useEffect(() => {
    let alive = true;
    setData(null);
    setError('');
    setEditing(false);
    setSavingRel(null);
    api.get(id).then(
      (d) => alive && (setData(d), setNotes(d.entry.notes)),
      (e) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [id]);

  if (error) return <div className="sheet sheet-empty"><p>{error}</p></div>;
  if (!data) return <div className="sheet sheet-loading" aria-busy="true" />;

  const { entry, contexts, review } = data;
  const headword = entry.lemma || entry.text;
  const forms = entry.forms?.length ? entry.forms : [entry.text.toLowerCase()];
  const showForms = forms.length > 1 || (entry.kind !== 'expression' && !!entry.lemma && forms[0] !== entry.lemma.toLowerCase());
  const terms = [entry.text, entry.lemma, ...forms];
  const headwordClass = entry.kind === 'expression' || headword.length > 38 ? 'expr' : headword.length > 18 ? 'long' : '';
  const relatedTitle =
    entry.kind === 'word' ? '常用词组与搭配' : entry.kind === 'expression' ? '句中值得记的表达' : '相关表达';

  function startEdit() {
    setDraft({
      kind: entry.kind,
      lemma: entry.lemma ?? entry.text,
      pattern: entry.pattern ?? '',
      meaning: entry.meaning ?? '',
      pos: entry.pos ?? '',
      phonetic: entry.phonetic ?? '',
    });
    setEditing(true);
  }

  async function saveEdit(e: React.FormEvent) {
    e.preventDefault();
    setSavingEdit(true);
    try {
      const { entry: updated } = await api.update(entry.id, {
        kind: draft.kind,
        lemma: draft.lemma.trim() || entry.text,
        pattern: draft.pattern.trim(),
        meaning: draft.meaning.trim(),
        pos: draft.pos.trim(),
        phonetic: draft.phonetic.trim(),
      });
      setData((d) => d && { ...d, entry: updated });
      onChanged(updated);
      setEditing(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingEdit(false);
    }
  }

  async function saveRelated(item: RelatedItem) {
    if (savingRel) return;
    setSavingRel(item.text);
    try {
      const primary = contexts[0];
      let inheritSentence = '';
      if (entry.kind === 'expression') {
        inheritSentence = primary?.sentence || entry.text;
      } else if (primary?.sentence && splitByTerms(primary.sentence, [item.text]).some((p) => p.match)) {
        inheritSentence = primary.sentence;
      }
      const useSource = inheritSentence && primary && inheritSentence === primary.sentence;
      const { entry: saved } = await api.capture({
        text: item.text,
        sentence: inheritSentence,
        url: useSource ? primary.url ?? undefined : undefined,
        title: useSource ? primary.title ?? undefined : undefined,
        kind: item.kind ?? 'phrase',
        pattern: item.pattern || undefined,
      });
      setData((d) =>
        d && {
          ...d,
          entry: {
            ...d.entry,
            related: d.entry.related.map((r) => (r.text === item.text ? { ...r, savedEntryId: saved.id } : r)),
          },
        },
      );
      onAddedRelated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingRel(null);
    }
  }

  async function reEnrich() {
    setBusy(true);
    try {
      const d = await api.enrich(entry.id);
      setData((prev) => ({ ...d, review: prev?.review }));
      onChanged(d.entry);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveNotes() {
    if (notes === entry.notes) return;
    const { entry: updated } = await api.update(entry.id, { notes });
    setData((d) => d && { ...d, entry: updated });
    onChanged(updated);
  }

  async function removeEntry() {
    if (!confirm(`删除「${headword}」及其全部语境？`)) return;
    await api.remove(entry.id);
    onDeleted(entry.id);
  }

  async function removeContext(ctx: Context) {
    if (!confirm('删除这条语境？')) return;
    await api.removeContext(ctx.id);
    setData((d) => d && { ...d, contexts: d.contexts.filter((c) => c.id !== ctx.id) });
  }

  return (
    <article className="sheet" key={entry.id}>
      <header className="headword-block">
        {editing ? (
          <form className="inline-edit" onSubmit={saveEdit}>
            <div className="edit-kinds" role="radiogroup" aria-label="类型">
              {KIND_LIST.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={draft.kind === k}
                  className={draft.kind === k ? 'on' : ''}
                  onClick={() => setDraft((d) => ({ ...d, kind: k }))}
                >
                  {KIND_LABELS[k]}
                </button>
              ))}
            </div>
            <label>
              <span>词条 / 表达内容</span>
              <textarea
                value={draft.lemma}
                onChange={(e) => setDraft((d) => ({ ...d, lemma: e.target.value }))}
                rows={draft.kind === 'expression' || draft.lemma.length > 38 ? 2 : 1}
              />
            </label>
            <label>
              <span>结构模板</span>
              <input
                value={draft.pattern}
                onChange={(e) => setDraft((d) => ({ ...d, pattern: e.target.value }))}
                placeholder="例如 take [sth] into account 或 与其 [A]，不如 [B]"
              />
            </label>
            <label>
              <span>核心含义</span>
              <input
                value={draft.meaning}
                onChange={(e) => setDraft((d) => ({ ...d, meaning: e.target.value }))}
                placeholder="中文核心释义或表达意图"
              />
            </label>
            <div className="edit-row">
              <label>
                <span>词性 / 标签</span>
                <input value={draft.pos} onChange={(e) => setDraft((d) => ({ ...d, pos: e.target.value }))} placeholder="如 phr. / 金句" />
              </label>
              <label>
                <span>音标（可选）</span>
                <input value={draft.phonetic} onChange={(e) => setDraft((d) => ({ ...d, phonetic: e.target.value }))} placeholder="/.../" />
              </label>
            </div>
            <div className="edit-actions">
              <button type="button" className="btn" onClick={() => setEditing(false)}>取消</button>
              <button type="submit" className="btn primary" disabled={savingEdit}>{savingEdit ? '保存中…' : '保存更改'}</button>
            </div>
          </form>
        ) : (
          <>
            <h1 className={`headword ${headwordClass}`}>{headword}</h1>
            <div className="pron">
              <span className="kind-badge">{KIND_LABELS[entry.kind]}</span>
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
            {showForms && (
              <p className="form-note">
                {forms.length > 1 ? `记录过的 ${forms.length} 种形式` : '原文写作'}
                <span className="forms">
                  {forms.map((f) => <em key={f}>{f}</em>)}
                </span>
              </p>
            )}
            {showForms && entry.form_note && <p className="form-note faint">{entry.form_note}</p>}
            {entry.meaning && <p className="meaning">{entry.meaning}</p>}
            {entry.definition_en && <p className="definition">{entry.definition_en}</p>}
          </>
        )}
      </header>

      {(entry.enrich_status === 'pending' || entry.enrich_status === 'error') && (
        <div className={`notice ${entry.enrich_status}`}>
          <span>
            {entry.enrich_status === 'pending' ? '还没有解析结果。' : `解析失败：${entry.enrich_error ?? '未知错误'}`}
            请确认模型服务正常运行。
          </span>
          <button className="btn" onClick={reEnrich} disabled={busy}>{busy ? '解析中…' : '重新解析'}</button>
        </div>
      )}

      <section className="block">
        <h2>语境 <span className="count">{contexts.length}</span></h2>
        <ol className="contexts">
          {contexts.map((c) => (
            <li key={c.id} className="context">
              <blockquote className="sentence">
                {c.sentence ? (
                  sameText(c.sentence, headword) ? (
                    c.sentence
                  ) : (
                    <Highlight text={c.sentence} terms={[c.form, ...terms]} />
                  )
                ) : (
                  <span className="faint">（无额外上下文句子）</span>
                )}
              </blockquote>
              {c.translation && <p className="translation">{c.translation}</p>}
              {(c.meaning || c.explanation) && (
                <p className="gloss">
                  {c.meaning && <strong>{c.meaning}</strong>}
                  {c.explanation && <span>{c.explanation}</span>}
                </p>
              )}
              <footer className="source">
                {c.url ? (
                  <a href={c.url} target="_blank" rel="noreferrer" title={c.url}>
                    {c.title || hostname(c.url)}
                  </a>
                ) : (
                  <span>手动添加</span>
                )}
                {c.url && c.title && <span className="faint">{hostname(c.url)}</span>}
                <span className="faint">{shortDate(c.created_at)}</span>
                <button className="link-btn" onClick={() => removeContext(c)}>删除</button>
              </footer>
            </li>
          ))}
        </ol>
      </section>

      {entry.related?.length > 0 && (
        <section className="block">
          <h2>{relatedTitle}</h2>
          <ul className="related-list">
            {entry.related.map((item) => (
              <li key={item.text} className="related-row">
                <div className="related-info">
                  <div className="related-head">
                    <span className="related-text">{item.text}</span>
                    {item.pattern && item.pattern !== item.text && (
                      <span className="related-pattern"><Pattern text={item.pattern} /></span>
                    )}
                  </div>
                  {item.meaning && <p className="related-meaning">{item.meaning}</p>}
                </div>
                {item.savedEntryId ? (
                  <Link to={`/entry/${item.savedEntryId}`} className="related-saved">已收录 →</Link>
                ) : (
                  <button
                    type="button"
                    className="btn related-add"
                    onClick={() => saveRelated(item)}
                    disabled={savingRel === item.text}
                  >
                    {savingRel === item.text ? '收录中…' : '+ 收入词库'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {entry.senses.length > 0 && (
        <section className="block">
          <h2>常见释义</h2>
          <dl className="senses">
            {entry.senses.map((s, i) => (
              <div key={i}>
                <dt>{s.pos}</dt>
                <dd>{s.meaning}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {entry.examples.length > 0 && (
        <section className="block">
          <h2>例句</h2>
          <ul className="examples">
            {entry.examples.map((ex, i) => (
              <li key={i}>
                <p className="ex-en">
                  <span><Highlight text={ex.en} terms={terms} /></span>
                  <SpeakButton text={ex.en} label="朗读例句" />
                </p>
                {ex.zh && <p className="ex-zh">{ex.zh}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="block">
        <h2>笔记</h2>
        <textarea
          className="notes"
          value={notes}
          placeholder="写下联想、使用场景或替换说法……离开输入框时自动保存"
          onChange={(e) => setNotes(e.target.value)}
          onBlur={saveNotes}
          rows={3}
        />
      </section>

      <footer className="sheet-actions">
        <span className="faint">
          首次记录于 {shortDate(entry.created_at)}
          {review && <>，已复习 {review.reps} 次，下次复习 {formatDue(review.due_at)}</>}
          {entry.enrich_status === 'manual' ? (
            <><br />手动录入</>
          ) : (
            entry.enrich_model && <><br />由 {entry.enrich_model} 解析</>
          )}
        </span>
        <button className="btn" onClick={() => (editing ? setEditing(false) : startEdit())}>
          {editing ? '取消编辑' : '编辑'}
        </button>
        <button className="btn" onClick={reEnrich} disabled={busy}>{busy ? '解析中…' : '重新解析'}</button>
        <MergeControl entry={entry} onMerged={(target) => onMerged(entry.id, target)} />
        <button className="btn danger" onClick={removeEntry}>删除</button>
      </footer>
    </article>
  );
}
