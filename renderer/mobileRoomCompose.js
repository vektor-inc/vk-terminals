"use strict";

// スマホ画面の相談ルームの、返事の入力欄（issue #826）。
// スレッドごとに別の要素を作って持ち続ける。書いた文・カーソル・送信の状態は要素と一緒に残るため、
// 会話の切り替えや定期更新で、別のスレッドへ混ざったり消えたりしない。
(function () {
  var Model = window.VKResidentRoomModel;
  var State = window.VKMobileRoomState;
  var PREVIEW_DELAY = 300;
  var MAX_INPUT_HEIGHT = 120;
  var MAX_RETRY_GAP = 15; // 宛先の確認が失敗し続けるときに、次の確認まで見送る会話の更新の回数の上限
  var SEND_MESSAGES = {
    failed: "送信できませんでした。書いた文は残っています。もう一度送信してください。",
    full: "送信できませんでした。このスレッドには、これ以上記録できません。パソコンの相談ルームで新しい相談を始めてください。書いた文は残っています。",
    deleted: "送信できませんでした。このスレッドは削除されています。",
    "too-large": "送信できませんでした。文章が長すぎます。短くするか、分けて送ってください（日本語は約 2,700 文字まで）。書いた文は残っています。",
    invalid: "送信できませんでした。空でない文章にし、制御文字や不可視の文字（ゼロ幅文字など）を含めないでください。",
    unknown: "送信できたか確認できません。先に会話を確かめ、出ていなければもう一度送信してください。"
  };
  var OFFLINE_HINT = "つながると送信できます。書いた文は残っています。";
  var serial = 0;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  // 押しても入力欄のフォーカスを奪わないボタン（キーボードを閉じさせない）。
  function button(className, text, onClick) {
    var node = el("button", className, text);
    node.type = "button";
    node.addEventListener("mousedown", function (event) { event.preventDefault(); });
    node.addEventListener("click", onClick);
    return node;
  }
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

  /**
   * @param {{threadId: string, request: Function, layout: Function, announce: Function, onSend: Function, onSent: Function, onNotSent: Function, onDeleted: Function, onAuth: Function}} deps
   * request は相談ルームの通信（mobileRoom.js）。layout は、高さが変わる書き換えを会話の末尾を保って行う。
   * announce は、画面に常にある読み上げ領域へ流す。
   */
  function create(deps) {
    var context = { agents: null, replyCount: 0, offline: false };
    var contextKey = "";
    var sending = false, composing = false, disposed = false;
    var attempt = null; // 直近に送った文と、その識別番号
    var uncertain = false; // 直近の送信が届いたか分からない。次に送るまで、案内を残す
    var revision = 0, previewTimer = null, hintKey = "";
    var previewFailures = 0, retryWait = null; // retryWait が null でなければ、宛先の確認をやり直す

    var node = el("div", "mroom-compose");
    var to = el("div", "mroom-to");
    to.setAttribute("role", "group");
    to.setAttribute("aria-label", "宛先");
    var toLabel = el("span", "mroom-to-label", "宛先");
    toLabel.setAttribute("aria-hidden", "true");
    var status = el("p", "mroom-send-status");
    status.setAttribute("role", "status");
    var row = el("div", "mroom-compose-row");
    var input = el("textarea", "mroom-input");
    input.rows = 1;
    input.placeholder = "返事を入力";
    input.setAttribute("aria-label", "返事");
    var send = button("mroom-send", "送信", submit);
    row.append(input, send);
    var hint = el("p", "mroom-hint");
    hint.id = "mroom-hint-" + (++serial);
    input.setAttribute("aria-describedby", hint.id);
    node.append(to, status, row, hint);

    // 文が変わらないときは何もしない（宛先を選び直している途中で、箱を文の位置へ戻さない）。
    function setStatus(outcome) {
      var text = outcome ? SEND_MESSAGES[outcome] : "";
      if (status.textContent === text) return;
      deps.layout(function () { setText(status, text); });
      if (text) revealStatus();
    }
    // 箱が低くて中をスクロールするときは、文が送信の行の裏や箱の外に出るため、出た時点で文の先頭を見せる。
    // CSS は箱のスクロール位置を変えられないため、ここで動かす。見えていれば動かさない。
    function revealStatus() {
      var box = node.parentNode;
      if (!box) return;
      var view = box.getBoundingClientRect(), text = status.getBoundingClientRect();
      if (text.top >= view.top && text.bottom <= row.getBoundingClientRect().top) return;
      box.scrollTop += text.top - view.top - 4;
    }
    function resize() {
      deps.layout(function () {
        input.style.height = "auto";
        if (input.scrollHeight) input.style.height = Math.min(input.scrollHeight + 2, MAX_INPUT_HEIGHT) + "px";
      });
    }

    function renderSend() {
      setText(send, sending ? "送信中…" : "送信");
      send.setAttribute("aria-disabled", String(sending || context.offline));
      input.readOnly = sending;
    }

    // ─── 宛先のボタン ───────────────────────────────────────────────────────
    var toKey = "";
    function renderRecipients() {
      var agents = context.agents || [];
      var key = JSON.stringify(agents);
      if (key !== toKey) {
        toKey = key;
        to.replaceChildren.apply(to, [toLabel].concat(agents.map(function (agent) {
          var choice = button("mroom-to-button", "@" + agent.name + (agent.stopped ? agent.stopUnconfirmed ? "（停止未確認）" : "（停止中）" : ""), function () { toggle(agent); });
          choice.dataset.name = agent.name;
          return choice;
        })));
      }
      to.hidden = !agents.length;
      Array.from(to.querySelectorAll("button")).forEach(function (choice, index) {
        var pressed = Model.hasRecipient(input.value, choice.dataset.name, agents);
        choice.setAttribute("aria-pressed", String(pressed));
        choice.setAttribute("aria-disabled", String(sending || (agents[index].stopped && !pressed)));
      });
    }
    function toggle(agent) {
      if (sending || composing) return;
      if (agent.stopped && !Model.hasRecipient(input.value, agent.name, context.agents)) return;
      var next = Model.toggleMention(input.value, agent.name, context.agents, input.selectionStart);
      input.value = next.text;
      input.setSelectionRange(next.caret, next.caret);
      edited();
    }

    // ─── 届く相手の案内 ─────────────────────────────────────────────────────
    // 本体に聞かずに決まる案内。聞く必要があれば null。
    function fixedHint(text) {
      return context.offline ? OFFLINE_HINT : State.localHint(text, context.replyCount, (context.agents || []).length);
    }
    function updateHint(delay, retry) {
      var text = input.value;
      // 本文も会話も変わっていなければ、確かめ直さない（案内をちらつかせない）。
      var key = JSON.stringify([text, context]);
      if (key === hintKey) return;
      hintKey = key;
      retryWait = null;
      if (!retry) previewFailures = 0;
      var current = ++revision;
      clearTimeout(previewTimer);
      var fixed = fixedHint(text);
      if (fixed !== null) { deps.layout(function () { setText(hint, fixed); }); return; }
      // 確かめ直す間は、前の本文や会話に対する案内を残さない。
      // 同じ内容のやり直しでは「確認できません」のままにする（表示を往復させない）。
      if (!retry) deps.layout(function () { setText(hint, "宛先を確認しています…"); });
      previewTimer = setTimeout(async function () {
        var result = await deps.request("preview", { thread: deps.threadId, text: text });
        if (disposed || current !== revision) return;
        if (result.problem === "auth") { deps.onAuth(); return; }
        if (result.data && Array.isArray(result.data.recipients)) {
          previewFailures = 0;
          // 会話の取得と宛先の状態が違う応答は出さず、次に会話を取得できたときに確かめ直す。
          if (result.data.previewRev !== context.previewRev) {
            hintKey = "";
            retryWait = 0;
            deps.layout(function () { setText(hint, "宛先を確認しています…"); });
            return;
          }
        } else {
          // 失敗は確認済みにしない。続くときは、やり直すまでの間隔を 0・1・3・7・15 回と広げる。
          hintKey = "";
          previewFailures += 1;
          retryWait = Math.min(Math.pow(2, previewFailures - 1) - 1, MAX_RETRY_GAP);
        }
        deps.layout(function () { setText(hint, State.previewHint(result.data)); });
      }, delay);
    }
    // 利用者が文を変えた後の更新。直前の送信の失敗は、もう示さない。
    // 届いたか分からない場合の案内だけは、二重に送らないように、次に送るまで残す。
    function edited() {
      // 欄を空にした後の文は、同じ内容でも新しい発言にする。
      if (!input.value) attempt = null;
      setStatus(uncertain ? "unknown" : "");
      resize();
      renderRecipients();
      updateHint(PREVIEW_DELAY);
    }

    // ─── 送信 ───────────────────────────────────────────────────────────────
    async function submit() {
      if (sending || context.offline) return;
      var text = input.value;
      if (!text.trim()) { input.focus(); return; }
      if (State.tooLong(text)) { setStatus("too-large"); return; }
      attempt = State.sendAttempt(attempt, text, window.crypto);
      deps.onSend();
      sending = true;
      uncertain = false;
      setStatus("");
      deps.announce("送信中");
      renderSend();
      renderRecipients();
      var result = await deps.request("post", { thread: deps.threadId, text: text, requestId: attempt.id });
      if (disposed) return;
      sending = false;
      renderSend();
      if (result.problem === "auth") { deps.onAuth(); return; }
      var outcome = State.sendOutcome(result);
      if (outcome === "sent") {
        input.value = "";
        attempt = null;
        resize();
        updateHint(0);
        deps.announce("送信しました");
      } else {
        uncertain = outcome === "unknown";
        // 失敗の文は状態の要素が読み上げる。「送信中」は消して、次の送信でもう一度読めるようにする。
        deps.announce("");
        setStatus(outcome);
      }
      renderRecipients();
      // 自動では送り直さず、会話を読み直して、届いたかを利用者が確かめられるようにする。
      if (outcome === "sent") deps.onSent();
      else if (outcome === "deleted") deps.onDeleted();
      else deps.onNotSent();
    }

    input.addEventListener("input", edited);
    input.addEventListener("compositionstart", function () { composing = true; });
    input.addEventListener("compositionend", function () { composing = false; });

    return {
      node: node,
      input: input,
      update: function (next) {
        var key = JSON.stringify(next);
        if (key === contextKey) return;
        contextKey = key;
        context = next;
        renderSend();
        renderRecipients();
        // 宛先の確認が失敗し続けている間は、会話が変わっても待ちを引き継ぐ。やり直しは refresh が最新の状態で行う。
        if (previewFailures && fixedHint(input.value) === null) return;
        updateHint(0);
      },
      // 会話の取得に成功するたびに呼ぶ（変化が無い場合も）。結果を出せていない宛先の確認だけをやり直す。
      refresh: function () {
        if (retryWait === null) return;
        if (retryWait > 0) retryWait -= 1;
        else updateHint(0, true);
      },
      // 「〇〇に返事を書く」。宛先に無ければ足して、入力欄を開く。
      writeTo: function (name) {
        if (!sending && !Model.hasRecipient(input.value, name, context.agents || [{ name: name }])) {
          input.value = "@" + name + " " + input.value;
          edited();
        }
        input.focus({ preventScroll: true });
        input.setSelectionRange(input.value.length, input.value.length);
      },
      dispose: function () {
        disposed = true;
        clearTimeout(previewTimer);
        node.remove();
      }
    };
  }

  window.VKMobileRoomCompose = { create: create };
})();
