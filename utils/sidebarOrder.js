'use strict';
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKSidebarOrder = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const STORAGE_KEY = 'vkt.sidebarOrder';
  const normalize = value => Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && id))] : [];
  function read(storage) {
    try { return normalize(JSON.parse((storage || globalThis.localStorage).getItem(STORAGE_KEY))); }
    catch (_error) { return []; } // 保存領域が使えなくても起動する。
  }
  function write(order, storage) {
    try { (storage || globalThis.localStorage).setItem(STORAGE_KEY, JSON.stringify(normalize(order))); return true; }
    catch (_error) { return false; } // 容量不足でも画面上の操作は続ける。
  }
  function merge(saved, defaults) {
    const result = normalize(saved);
    defaults.forEach((id, index) => {
      if (result.includes(id)) return;
      const previous = defaults.slice(0, index).reverse().find(item => result.includes(item));
      result.splice(previous ? result.indexOf(previous) + 1 : 0, 0, id);
    });
    return result;
  }
  function move(order, visible, id, direction) {
    const result = [...order];
    const index = visible.indexOf(id);
    const other = visible[index + direction];
    if (index < 0 || !other || ![-1, 1].includes(direction)) return result;
    const a = result.indexOf(id), b = result.indexOf(other);
    if (a >= 0 && b >= 0) [result[a], result[b]] = [result[b], result[a]];
    return result;
  }
  return { STORAGE_KEY, read, write, merge, move };
});
