/** Renders a structural pattern, highlighting replaceable `[slot]` placeholders as subtle pills. */
export function Pattern({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]]+\])/g).filter(Boolean);
  return (
    <span className="pattern-text">
      {parts.map((part, i) =>
        part.startsWith('[') && part.endsWith(']') && part.length > 2 ? (
          <span key={i} className="slot">
            {part.slice(1, -1)}
          </span>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </span>
  );
}
