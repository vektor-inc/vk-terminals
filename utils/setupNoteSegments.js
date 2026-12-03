// セットアップ注記の短い括弧書きを、狭いパネルでも途中で割らない単位に分ける。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VKSetupNoteSegments = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';

  /** @returns {{ text: string, nowrap: boolean }[]} */
  function splitSetupNote(text) {
    const segments = [];
    const pattern = /「[^「」]+」|（[^（）]+）/gu;
    let position = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index > position) segments.push({ text: text.slice(position, match.index), nowrap: false });
      // 14 字を超える括弧書きは、最小幅で横にはみ出すため通常の折り返しに任せる。
      segments.push({ text: match[0], nowrap: Array.from(match[0]).length <= 14 });
      position = match.index + match[0].length;
    }
    if (position < text.length || segments.length === 0) segments.push({ text: text.slice(position), nowrap: false });
    return segments;
  }

  return { splitSetupNote };
});
