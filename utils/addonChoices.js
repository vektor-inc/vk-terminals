'use strict';

// 追加リストの選択肢から起動する指示を組み立てる。確認ダイアログの表示と main の起動が
// ずれないように、renderer と main で同じ関数を使う。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKAddonChoices = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // selections は [{ id, value }]。指示の文章は宣言（choices）の側からだけ取る。
  // 選択の不足・重複・宣言に無い id や value・型の不正は null を返す。
  // choices が無い宣言は、selections が無いときだけ受け付ける。
  function composePrompt(initialPrompt, choices, selections) {
    if (!choices) return selections === undefined ? { prompt: initialPrompt, added: '' } : null;
    if (!Array.isArray(selections) || selections.length !== choices.length) return null;
    // id をオブジェクトのキーにすると __proto__ などで誤動作するため Map を使う。
    const selected = new Map();
    for (const selection of selections) {
      if (!selection || typeof selection.id !== 'string' || typeof selection.value !== 'string' || selected.has(selection.id)) return null;
      selected.set(selection.id, selection.value);
    }
    const added = [];
    for (const choice of choices) {
      const option = choice.options.find((entry) => entry.value === selected.get(choice.id));
      if (!option) return null;
      if (option.prompt) added.push(option.prompt);
    }
    return { prompt: [initialPrompt, ...added].join(' '), added: added.join(' ') };
  }

  return { composePrompt };
});
