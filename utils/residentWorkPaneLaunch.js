'use strict';
/** 作業側へ常駐専用のアクセス・起動設定を継承しない。 */
function withoutResidentCredentials(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^VK_.*RESIDENT|^VK_RESIDENT|^RESIDENT_|^VK_TERMINALS_PANE_ACCESS|^VK_TERMINALS_MCP/.test(key)));
}
module.exports = { withoutResidentCredentials };
