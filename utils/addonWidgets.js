'use strict';

// Orchestrator の追加リスト契約を main プロセスで再検査する。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const launchAttempts = require('./launchAttempts');
const { composePrompt } = require('./addonChoices');
const promptDirectories = new Set();

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_MULTILINE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

function validId(value) {
  return typeof value === 'string' && value.length <= 64 && ID_PATTERN.test(value);
}

function requiredText(value, max, multiline = false) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || (multiline ? FORBIDDEN_MULTILINE : FORBIDDEN).test(value)) throw new Error('invalid addon text');
  return value;
}

// 作業ペインを開く前に選ぶ項目。空の配列は項目なしと同じなので undefined を返す。
function validateChoices(raw, initialPrompt) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 10) throw new Error('invalid addon choices');
  const ids = new Set();
  // どの組み合わせを選んでも上限に収まるかを、欄ごとの最長の指示と区切りの空白で確かめる。
  let longest = initialPrompt.length;
  const choices = Array.from(raw, (choice) => {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) throw new Error('invalid addon choice');
    const id = requiredText(choice.id, 200);
    if (ids.has(id)) throw new Error('duplicate addon choice');
    ids.add(id);
    const label = requiredText(choice.label, 200);
    if (!Array.isArray(choice.options) || !choice.options.length || choice.options.length > 20) throw new Error('invalid addon options');
    const values = new Set();
    let extra = 0;
    const options = Array.from(choice.options, (option) => {
      if (!option || typeof option !== 'object' || Array.isArray(option)) throw new Error('invalid addon option');
      const value = requiredText(option.value, 200);
      if (values.has(value)) throw new Error('duplicate addon option');
      values.add(value);
      const prompt = option.prompt === '' ? '' : requiredText(option.prompt, 8000, true);
      if (prompt) extra = Math.max(extra, prompt.length + 1);
      return { value, label: requiredText(option.label, 200), prompt };
    });
    longest += extra;
    return { id, label, options };
  });
  if (longest > 8000) throw new Error('addon prompt too long');
  return choices.length ? choices : undefined;
}

// 選ばれた id と value から指示を組み立てた openPane を返す。選択が宣言に合わなければ null。
function applySelections(openPane, selections) {
  const composed = composePrompt(openPane.initialPrompt, openPane.choices, selections);
  return composed && { ...openPane, initialPrompt: composed.prompt };
}

function validateDeclaration(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== 1 || raw.kind !== 'addon-list' || !Array.isArray(raw.cards) || raw.cards.length > 100) throw new Error('invalid addon declaration');
  if (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt)) || !Number.isFinite(raw.staleThresholdMs) || raw.staleThresholdMs <= 0) throw new Error('invalid addon freshness');
  const ids = new Set();
  const cards = raw.cards.map((card) => {
    if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error('invalid addon card');
    const id = requiredText(card.id, 200);
    if (ids.has(id)) throw new Error('duplicate addon card');
    ids.add(id);
    const result = { id, title: requiredText(card.title, 200) };
    if (card.url !== undefined) {
      const value = requiredText(card.url, 2048);
      let url;
      try { url = new URL(value.trim()); } catch { throw new Error('invalid addon URL'); }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error('invalid addon URL');
      result.url = url.href;
    }
    if (card.openPane !== undefined) {
      const button = card.openPane;
      if (!button || typeof button !== 'object' || Array.isArray(button)) throw new Error('invalid addon action');
      const cwd = requiredText(button.cwd, 4096);
      if (!path.isAbsolute(cwd)) throw new Error('invalid addon directory');
      result.openPane = {
        label: requiredText(button.label, 200),
        ariaLabel: requiredText(button.ariaLabel, 200),
        cwd: path.normalize(cwd),
        initialPrompt: requiredText(button.initialPrompt, 8000, true),
      };
      const choices = validateChoices(button.choices, result.openPane.initialPrompt);
      if (choices) result.openPane.choices = choices;
    }
    return result;
  });
  return { schemaVersion: 1, kind: 'addon-list', updatedAt: raw.updatedAt, staleThresholdMs: raw.staleThresholdMs, title: requiredText(raw.title, 200), emptyText: requiredText(raw.emptyText, 200), cards };
}

function registeredIds(config) {
  if (!config || typeof config.addonWidgetsPath !== 'string' || !path.isAbsolute(config.addonWidgetsPath) || !Array.isArray(config.addonWidgetIds)) return [];
  return [...new Set(config.addonWidgetIds.filter(validId))];
}

function readDeclaration(config, id) {
  if (!validId(id) || !registeredIds(config).includes(id)) return null;
  try {
    const file = path.join(config.addonWidgetsPath, `${id}.json`);
    if (fs.statSync(file).size > 2 * 1024 * 1024) return null;
    return validateDeclaration(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch { return null; }
}

function readDeclarations(config) {
  return registeredIds(config).map((id) => ({ id, widget: readDeclaration(config, id) })).filter((entry) => entry.widget);
}

function resolveCard(config, listId, cardId) {
  const widget = readDeclaration(config, listId);
  if (!widget || typeof cardId !== 'string') return null;
  const card = widget.cards.find((entry) => entry.id === cardId && entry.openPane);
  if (!card) return null;
  let exists = false;
  try { exists = fs.statSync(card.openPane.cwd).isDirectory(); } catch { /* missing directory */ }
  const digest = crypto.createHash('sha256').update(JSON.stringify([listId, card.id, card.openPane.cwd, card.openPane.initialPrompt, card.openPane.choices])).digest('hex');
  return { listId, listTitle: widget.title, card, exists, digest };
}

function matchesDigest(request, resolved) {
  return typeof request?.digest === 'string' && request.digest === resolved.digest;
}

// 本文をシェルのソースではなく、所有者のみ読めるファイルにする。
function writePromptArgument(prompt) {
  const content = requiredText(prompt, 8000, true);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addon-prompt-'));
  try {
    fs.chmodSync(directory, 0o700);
    const file = path.join(directory, 'prompt.txt');
    fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
    const argument = launchAttempts.buildPromptArgument(file);
    promptDirectories.add(directory);
    return { argument, file };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

// PTY 作成失敗時は初期プロンプトをアプリ終了まで残さない。
function discardPromptArgument(file) {
  const directory = path.dirname(file);
  if (!promptDirectories.has(directory)) return;
  try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* 元の起動エラーを優先する */ }
  promptDirectories.delete(directory);
}

process.on('exit', () => {
  for (const directory of promptDirectories) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* cleanup only */ }
  }
});

module.exports = { validId, requiredText, validateDeclaration, registeredIds, readDeclaration, readDeclarations, resolveCard, matchesDigest, applySelections, writePromptArgument, discardPromptArgument };
