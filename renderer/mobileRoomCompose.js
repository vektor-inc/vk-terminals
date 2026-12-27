"use strict";

// スマホ画面の相談ルームの、返事の入力欄（issue #826）。
// スレッドごとに別の要素を作って持ち続ける。書いた文・カーソル・送信の状態は要素と一緒に残るため、
// 会話の切り替えや定期更新で、別のスレッドへ混ざったり消えたりしない。
(function () {
  var Model = window.VKResidentRoomModel;
  var State = window.VKMobileRoomState;
  var PREVIEW_DELAY = 300;
  var MAX_INPUT_HEIGHT = 120;
  var SEND_MESSAGES = {
    failed: "送信できませんでした。書いた文は残っています。もう一度送信してください。",
    "too-large": "送信できませんでした。文章は 4,000 文字・8 KiB 以内にしてください。",
    invalid: "送信できませんでした。空でない文章にし、制御文字や不可視の文字（ゼロ幅文字など）を含めないでください。",
    unknown: "送信できたか確認できません。会話に出ていなければ、もう一度送信してください。"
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
   * @param {{threadId: string, request: Function, layout: Function, onSent: Function, onUnknown: Function, onAuth: Function}} deps
   * request は相談ルームの通信（mobileRoom.js）。layout は、高さが変わる書き換えを会話の末尾を保って行う。
   */
  function create(deps) {
    var context = { agents: null, replyCount: 0, offline: false };
    var contextKey = "";
    var sending = false, composing = false, disposed = false;
    var attempt = null; // 直近に送った文と、その識別番号
    var revision = 0, previewTimer = null;

    var node = el("div", "mroom-compose");
    var to = el("div", "mroom-to");
    to.setAttribute("role", "group");
    to.setAttribute("aria-label", "宛先");
    var toLabel = el("span", "mroom-to-label", "宛先");
    toLabel.setAttribute("aria-hidden", "true");
    var status = el("p", "mroom-send-status");
    status.setAttribute("role", "status");
    status.hidden = true;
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

    function setStatus(outcome) {
      deps.layout(function () {
        setText(status, outcome ? SEND_MESSAGES[outcome] : "");
        status.hidden = !outcome;
      });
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
          var choice = button("mroom-to-button", "@" + agent.name + (agent.stopped ? "（停止中）" : ""), function () { toggle(agent); });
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
    function updateHint(delay) {
      var current = ++revision;
      clearTimeout(previewTimer);
      var fixed = context.offline ? OFFLINE_HINT : State.localHint(input.value, context.replyCount, (context.agents || []).length);
      if (fixed !== null) { deps.layout(function () { setText(hint, fixed); }); return; }
      if (!hint.textContent) setText(hint, "宛先を確認しています…");
      var text = input.value;
      previewTimer = setTimeout(async function () {
        var result = await deps.request("preview", { thread: deps.threadId, text: text });
        if (disposed || current !== revision) return;
        if (result.problem === "auth") { deps.onAuth(); return; }
        deps.layout(function () { setText(hint, State.previewHint(result.data)); });
      }, delay);
    }
    // 利用者が文を変えた後の更新。直前の送信の失敗は、もう示さない。
    function edited() {
      // 欄を空にした後の文は、同じ内容でも新しい発言にする。
      if (!input.value) attempt = null;
      setStatus("");
      resize();
      renderRecipients();
      updateHint(PREVIEW_DELAY);
    }

    // ─── 送信 ───────────────────────────────────────────────────────────────
    async function submit() {
      if (sending || context.offline) return;
      var text = input.value;
      if (!text.trim()) { input.focus(); return; }
      attempt = State.sendAttempt(attempt, text, window.crypto);
      sending = true;
      setStatus("");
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
      } else setStatus(outcome);
      renderRecipients();
      // 自動では送り直さず、会話を読み直して、届いたかを利用者が確かめられるようにする。
      if (outcome === "sent") deps.onSent();
      else deps.onUnknown();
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
        updateHint(0);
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
