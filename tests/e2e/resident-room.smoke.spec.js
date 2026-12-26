const { test } = require('@playwright/test');
const { runRoomScenario } = require('./helpers/resident-room-scenario');

for (const engine of ['claude', 'codex']) {
  // @title 常駐エージェント同士の相談ルーム
  // @step 相談役 A が相談役 B をメンションして投稿する
  // @check B が待機中になった時点で、B のペインに相談ルームからの新着が届き、B の返事が同じスレッドに付いて A に届く。メンションされていない C には何も届かない。
  // @check 要返事のないスレッドへの人の投稿は、メンションされた常駐だけに届く。一時停止中の投稿は断られて記録されず、再開でき、削除すると記録が消える。
  test(`${engine}: 常駐エージェント同士が相談ルームで相談できる`, async () => {
    test.setTimeout(240000);
    await runRoomScenario(engine);
  });
}
