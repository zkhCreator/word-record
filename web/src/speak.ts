export function speak(text: string) {
  if (!('speechSynthesis' in window) || !text) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[a-zA-Z]/g) || []).length;
  const isZh = cjk > 0 && cjk >= latin;
  u.lang = isZh ? 'zh-CN' : 'en-US';
  u.rate = isZh ? 0.95 : 0.9;
  const voices = speechSynthesis.getVoices();
  const voice = isZh
    ? voices.find((v) => v.lang.startsWith('zh') && /Tingting|Ting-Ting|Meijia|Sinji|Google 普通话|Xiaoxiao/i.test(v.name)) ||
      voices.find((v) => v.lang.startsWith('zh'))
    : voices.find((v) => v.lang === 'en-US' && /Samantha|Google US|Ava|Allison/.test(v.name));
  if (voice) u.voice = voice;
  speechSynthesis.speak(u);
}
