'use strict';
const fs = require('fs');
const path = require('path');
const { resolvePersonalCodexHome } = require('./codexSessionDirs');
const { isValidCodexModel } = require('../renderer/claudeModel');

const FALLBACK = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol'];

// 個人用キャッシュだけを読み、壊れている場合も編集画面を使えるよう予備候補を返す。
function readCodexModelOptions(codexHome = resolvePersonalCodexHome()) {
  try {
    const file = path.join(codexHome, 'models_cache.json');
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return [...FALLBACK];
    const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(cache?.models)) return [...FALLBACK];
    const seen = new Set();
    const priority = model => typeof model.priority === 'number' && Number.isFinite(model.priority) ? model.priority : Infinity;
    const values = cache.models.map((model, index) => ({ model, index }))
      .filter(({ model }) => model?.visibility === 'list' && isValidCodexModel(model.slug))
      .sort((a, b) => priority(a.model) - priority(b.model) || a.index - b.index)
      .map(({ model }) => model.slug)
      .filter(slug => { if (seen.has(slug)) return false; seen.add(slug); return true; })
      .slice(0, 50);
    return values.length ? values : [...FALLBACK];
  } catch {
    // キャッシュは CLI が更新する任意ファイルのため、欠落・読み取り失敗は予備候補で補う。
    return [...FALLBACK];
  }
}

module.exports = { readCodexModelOptions };
