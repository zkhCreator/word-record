import { useState } from 'react';
import { api, type Entry, type EntryKind } from '../api';

const KIND_OPTIONS: { value: '' | EntryKind; label: string }[] = [
  { value: '', label: '自动' },
  { value: 'word', label: '单词' },
  { value: 'phrase', label: '词组' },
  { value: 'expression', label: '表达' },
];

export function AddForm({ onAdded, onClose }: { onAdded: (e: Entry) => void; onClose: () => void }) {
  const [text, setText] = useState('');
  const [sentence, setSentence] = useState('');
  const [kind, setKind] = useState<'' | EntryKind>('');
  const [customOpen, setCustomOpen] = useState(false);
  const [meaning, setMeaning] = useState('');
  const [pattern, setPattern] = useState('');
  const [skipEnrich, setSkipEnrich] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const { entry } = await api.capture({
        text,
        sentence,
        kind: kind || undefined,
        meaning: meaning.trim() || undefined,
        pattern: pattern.trim() || undefined,
        skipEnrich,
      });
      onAdded(entry);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="add-form" onSubmit={submit}>
      <textarea
        autoFocus
        className="add-main"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submit(e);
        }}
        placeholder="单词、词组、句型或想记住的表达"
        maxLength={1000}
        rows={2}
      />
      <div className="add-kinds" role="radiogroup" aria-label="类型">
        {KIND_OPTIONS.map((k) => (
          <button
            key={k.value || 'auto'}
            type="button"
            role="radio"
            aria-checked={kind === k.value}
            className={kind === k.value ? 'on' : ''}
            onClick={() => setKind(k.value)}
          >
            {k.label}
          </button>
        ))}
        <button
          type="button"
          className="link-btn inline"
          aria-expanded={customOpen}
          onClick={() => setCustomOpen((o) => !o)}
        >
          {customOpen ? '收起自定义' : '自定义释义'}
        </button>
      </div>
      <textarea
        value={sentence}
        onChange={(e) => setSentence(e.target.value)}
        placeholder="所在句子或上下文（可选）"
        rows={2}
      />
      {customOpen && (
        <div className="add-custom">
          <input
            value={meaning}
            onChange={(e) => setMeaning(e.target.value)}
            placeholder="核心含义 / 记忆提示（可选）"
          />
          <input
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            placeholder="结构模板，如 take [sth] into account 或 与其 [A]，不如 [B]"
          />
          <label className="add-skip">
            <input
              type="checkbox"
              checked={skipEnrich}
              onChange={(e) => setSkipEnrich(e.target.checked)}
            />
            <span>跳过 AI 解析，直接保存</span>
          </label>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="submit" className="btn primary" disabled={busy || !text.trim()}>
          {busy ? (skipEnrich ? '保存中…' : '解析中…') : '添加'}
        </button>
      </div>
    </form>
  );
}
