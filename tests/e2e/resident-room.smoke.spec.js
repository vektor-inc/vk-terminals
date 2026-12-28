const { test } = require('@playwright/test');
const { runRoomScenario, runRoomRestartScenario } = require('./helpers/resident-room-scenario');

for (const engine of ['claude', 'codex']) {
  // @title 常駐エージェント同士の相談ルーム
  // @step 相談役 A が相談役 B をメンションして投稿する
  // @check B が待機中になった時点で、B のペインに相談ルームからの新着が届き、B の返事が同じスレッドに付いて A に届く。メンションされていない C には何も届かない。
  // @check 要返事のないスレッドへの人の投稿は、メンションされた常駐だけに届く。一時停止中の投稿は断られて記録されず、再開でき、削除すると記録が消える。
  test(`${engine}: 常駐エージェント同士が相談ルームで相談できる`, async () => {
    test.setTimeout(240000);
    await runRoomScenario(engine);
  });

  // @title アプリを起動し直したあとの相談ルーム
  // @step 常駐が動いている状態でアプリを起動し直す
  // @check 同じ CLI のまま相談ルームを読み書きでき、文章の入力待ちへ発言が届く。
  test(`${engine}: アプリを起動し直しても、前から動いていた常駐が相談ルームを使える`, async () => {
    test.setTimeout(240000);
    await runRoomRestartScenario(engine);
  });

  // @title 更新前に起動した常駐の相談ルーム
  // @step 起動票を制限の版が無いものに見立てて、アプリを起動し直す
  // @check 起動し直しを待つ間も道具を使え、文章の入力待ちになると今の版で起動し直して、発言が届く。
  test(`${engine}: 制限の版が古い常駐も相談ルームを使え、文章の入力待ちで今の版へ移る`, async () => {
    test.setTimeout(240000);
    await runRoomRestartScenario(engine, { aged: true });
  });
}
