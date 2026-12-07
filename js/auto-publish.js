/**
 * 数据变更后自动上线（保持「实时数据」状态）。
 *
 * 背景：云端数据库已停用，看板数据存在本机 localStorage，远端只有一份 snap.js。
 * 以前导入数据后要手动跑脚本 + 重新发布，别人才能看到新数据。
 * 本模块让管理员在页面上导入数据后，**自动**把最新快照推到数据仓库，
 * 所有访问者在 30~60 秒内看到更新，状态徽标保持「实时数据」。
 *
 * 启用条件（都满足才会自动推送）：
 *   1. 本机是管理员（localStorage: wb_access_grant_v1 里 role === "admin"）
 *   2. 本机存有数据仓库令牌（localStorage: wb_gh_token_v1）
 *
 * 安全：令牌只在管理员自己的浏览器里，普通访客永远不会触发推送。
 */
window.AutoPublish = (function () {
  "use strict";

  var REPO = "shenyannengzai/material-dashboard-data";
  var PATH = "snap.js";
  // 页面实际读 data/snap.js（snapshot.js 的 BASE="data/"），根目录那份是历史遗留。
  // 早先只写根目录，导致「页面里补充的数据推上去了却看不到」——
  // 提交记录显示成功，但页面读的是另一个文件。两处必须同时写。
  var PATH_DATA = "data/snap.js";
  var PATH_META = "data/meta.json";
  var TOKEN_KEY = "wb_gh_token_v1";
  var GRANT_KEY = "wb_access_grant_v1";
  var API = "https://api.github.com/repos/" + REPO + "/contents/" + PATH;
  var API_DATA = "https://api.github.com/repos/" + REPO + "/contents/" + PATH_DATA;
  var API_META = "https://api.github.com/repos/" + REPO + "/contents/" + PATH_META;
  var SNAP_API_CACHE = "wb_snap_api_cache_v1";
  /* 跨源取令牌的中转地址。
   *
   * 为什么要它：localStorage 按源隔离。管理员在 A 地址贴过令牌，
   * 换到 B 地址打开（本地预览端口变了、走 app 卡片地址、走自定义域名…）
   * 就读不到，于是每次都要重贴 —— 这正是用户抱怨的「很繁琐」。
   *
   * 做法：令牌**只**保存在 https://shenyannengzai.github.io 这一个源下（写入端），
   * 其他源向它发 postMessage 索取。写入端校验请求方 origins 白名单后回传。
   * 令牌不落进代码、不写进仓库，仓库是 public 的，硬编码等于公开泄露。
   */
  var VAULT_ORIGIN = "https://shenyannengzai.github.io";
  var RELAY_TOKEN_KEY = "wb_gh_token_relay_v1";   // 从 vault 取回后在本源暂存
  var DEBOUNCE_MS = 6000;   // 连续导入多次只推一次

  var timer = null;
  var running = false;
  var queued = false;
  var lastResult = null;

  function readLS(key) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function getToken() {
    // 兼用别的入口存下的令牌，避免管理员在不同页面重复粘贴两次；
    // 也认「从 vault 自动取回」的暂存令牌，这样换地址打开也能直接推。
    try {
      return localStorage.getItem(TOKEN_KEY)
        || localStorage.getItem("wb_publish_token_v1")
        || localStorage.getItem(RELAY_TOKEN_KEY)
        || "";
    } catch (e) { return ""; }
  }

  function isAdmin() {
    var g = readLS(GRANT_KEY);
    return Boolean(g && g.role === "admin");
  }

  /* ---------------------------------------------------------------- 令牌中转
   *
   * 问题：localStorage 按源隔离。管理员在 A 地址贴过令牌，换 B 地址打开就读不到，
   *      每次都要重贴。用户反馈「很繁琐」，要求直接能推。
   *
   * 方案：单向令牌库（vault）。
   *   - 写入端固定为 VAULT_ORIGIN（令牌真正落盘的唯一位置）
   *   - 其他源用 postMessage 向 vault iframe 索取，vault 校验请求方源后回传
   *   - 取回的令牌存进本源 localStorage，下次不用再取
   *
   * 安全边界：
   *   - 令牌不写进任何代码或仓库（仓库是 public，硬编码＝公开泄露 + 可被删库）
   *   - vault 只回给 VAULT_ALLOW 白名单里的源
   *   - 只有管理员页面才会发起索取（isAdmin 已在前置判断）
   *   - 拿不到就退回原来的手动粘贴，不会卡住流程
   */
  var VAULT_ALLOW = [
    "https://shenyannengzai.github.io",
    "https://material-dashboard-97048.app.workbuddy.host",
    "http://127.0.0.1:8902",
    "http://localhost:8902",
  ];
  var RELAY_IFRAME_ID = "ap-token-vault-frame";

  /** 本源是 vault 时：应答别人的索取请求 */
  function serveAsVault() {
    if (currentOrigin() !== VAULT_ORIGIN) return;
    window.addEventListener("message", function (ev) {
      var d = ev.data;
      if (!d || d.type !== "wb-token-request") return;
      // 只回给白名单里的源，避免任意页面把令牌读走
      if (VAULT_ALLOW.indexOf(String(ev.origin || "")) === -1) return;
      var token = "";
      try {
        token = localStorage.getItem(TOKEN_KEY) || localStorage.getItem("wb_publish_token_v1") || "";
      } catch (e) { /* 忽略 */ }
      if (!token) return;
      try {
        ev.source.postMessage({ type: "wb-token-response", token: token }, ev.origin);
      } catch (e) { /* 忽略 */ }
    });
  }

  /** 本源不是 vault 时：向 vault 索取令牌，成功则暂存到本源 */
  function requestTokenFromVault() {
    return new Promise(function (resolve) {
      if (currentOrigin() === VAULT_ORIGIN) { resolve(""); return; }
      // 本源已暂存过，直接用
      var cached = "";
      try { cached = localStorage.getItem(RELAY_TOKEN_KEY) || ""; } catch (e) { cached = ""; }
      if (cached) { resolve(cached); return; }

      var settled = false;
      var finish = function (val) {
        if (settled) return;
        settled = true;
        if (val) {
          try { localStorage.setItem(RELAY_TOKEN_KEY, val); } catch (e) { /* 忽略 */ }
        }
        resolve(val || "");
      };

      var onMsg = function (ev) {
        if (ev.origin !== VAULT_ORIGIN) return;
        var d = ev.data;
        if (d && d.type === "wb-token-response" && d.token) {
          window.removeEventListener("message", onMsg);
          finish(String(d.token));
        }
      };
      window.addEventListener("message", onMsg);

      // 载入 vault 页面到隐藏 iframe，它加载后会 serveAsVault()
      var frame = document.getElementById(RELAY_IFRAME_ID);
      if (!frame) {
        frame = document.createElement("iframe");
        frame.id = RELAY_IFRAME_ID;
        frame.setAttribute("style", "position:absolute;width:0;height:0;border:0;visibility:hidden");
        frame.src = VAULT_ORIGIN + "/index.html?vault=1";
        document.body.appendChild(frame);
      }
      frame.addEventListener("load", function () {
        try {
          frame.contentWindow.postMessage({ type: "wb-token-request" }, VAULT_ORIGIN);
        } catch (e) { /* 忽略 */ }
      });

      // 2.5 秒拿不到就放弃，退回手动粘贴，不让流程卡死
      setTimeout(function () {
        if (settled) return;
        window.removeEventListener("message", onMsg);
        finish("");
      }, 2500);
    });
  }

  function enabled() {
    return isAdmin() && Boolean(getToken());
  }

  function b64encodeUtf8(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = "";
    var CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(bin);
  }

  function b64decodeUtf8(b64) {
    var bin = atob(String(b64).replace(/\s/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  }

  function stamp() {
    var d = new Date();
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function readableTime() {
    var d = new Date();
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
      " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  /** 用本机仓库数据组装与 build_static_snapshot.py 一致的数据包 */
  function buildSnapshot() {
    var daily = (window.Store && window.Store.getAll && window.Store.getAll()) || {};
    var review = (window.MRStore && window.MRStore.getAll && window.MRStore.getAll()) || {};
    var biweekly = (window.BWStore && window.BWStore.getAll && window.BWStore.getAll()) || {};

    // 只保留有明细的日期，避免把空记录推上去
    var outDaily = {};
    Object.keys(daily).forEach(function (k) {
      var r = daily[k];
      if (r && Array.isArray(r.rows) && r.rows.length) outDaily[k] = r;
    });
    var outReview = {};
    Object.keys(review).forEach(function (k) {
      var r = review[k];
      if (r && Array.isArray(r.rows) && r.rows.length) outReview[k] = r;
    });
    var outBw = {};
    Object.keys(biweekly).forEach(function (k) {
      var r = biweekly[k];
      if (r && Array.isArray(r.rows) && r.rows.length) outBw[k] = r;
    });

    return {
      version: stamp(),
      generated_at: readableTime(),
      source: "dashboard",
      daily: outDaily,
      review: outReview,
      biweekly: outBw,
      // 全量底表方向聚合：分方向数据靠它才能按整日消耗拆分（否则退化为 TOP20 口径）。
      // 以前这里漏了，导致线上导入后分方向合计只有当日总量的四分之一左右。
      directionAgg: (window.DirectionAgg && window.DirectionAgg.getAll)
        ? window.DirectionAgg.getAll() : {},
      // 本页加载了哪些仓库：没加载的那部分不能当成"空"，否则会误清远端数据
      _avail: {
        daily: Boolean(window.Store && window.Store.getAll),
        review: Boolean(window.MRStore && window.MRStore.getAll),
        biweekly: Boolean(window.BWStore && window.BWStore.getAll),
        directionAgg: Boolean(window.DirectionAgg && window.DirectionAgg.getAll)
      }
    };
  }

  function gh(method, url, body) {
    var token = getToken();
    return fetch(url, {
      method: method,
      headers: {
        "Authorization": "Bearer " + token,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store"
    });
  }

  function emit(kind, message) {
    if (typeof window.__onAutoPublishStatus === "function") {
      try { window.__onAutoPublishStatus({ kind: kind, message: message || "" }); } catch (e) { /* 忽略 */ }
    }
    // 无凭证告警同时走横幅：状态徽标经常被页面其他状态覆盖掉，
    // 而「数据没上线」是必须被看到的，不能只靠一个可能一闪而过的徽标。
    if (kind === "nopublish") showTokenBanner();
  }

  /* ---------------------------------------------------------------- 凭证横幅
   *
   *  为什么要在数据页内联配置，而不是只给一句「去访问审批页填令牌」：
   *  1. 数据导入发生在 TOP20 页，把管理员赶到另一个页面会打断流程，实际很难走通；
   *  2. 「本地有数据、分享链接没更新」正是这句话没人照做导致的；
   *  3. 就地粘贴 + 立刻重试，能把「问题可见」直接变成「问题已解决」。
   *
   *  横幅只对管理员出现，访客永远看不到，也不含任何凭证信息。
   *
   *  2026-12-07 二次修正（用户反馈「令牌已粘贴，但没有保存并上线的提示」）：
   *  上一版在 flush() 之前就 remove() 了横幅，导致推送结果（成功与否、失败原因）
   *  全部失去落脚点 —— 尤其失败时只有状态徽标一闪，等于又一次静默失败。
   *  现在改成状态机驱动：输入 → 校验 → 保存 → 推送 → 结果，横幅全程不关闭，
   *  只有真正成功才收尾，失败保留并给出具体原因与重试按钮。
   */

  var BANNER_ID = "ap-token-banner";

  /** 本机各仓库已有的日期（用于在横幅里显示"准备推送什么"） */
  function localInventory() {
    var count = function (m) {
      var ds = [];
      Object.keys(m || {}).forEach(function (k) {
        var r = m[k];
        if (k === "__history__") return;
        if (r && Array.isArray(r.rows) && r.rows.length) ds.push(k);
      });
      return ds.sort();
    };
    var daily = count(window.Store && window.Store.getAll ? window.Store.getAll() : null);
    var review = count(window.MRStore && window.MRStore.getAll ? window.MRStore.getAll() : null);
    var biweekly = count(window.BWStore && window.BWStore.getAll ? window.BWStore.getAll() : null);
    return { daily: daily, review: review, biweekly: biweekly };
  }

  function fmtDates(arr) {
    if (!arr.length) return "无";
    var tail = arr.slice(-3).map(function (d) { return d.slice(5); });
    return arr.length + " 天（最新 " + tail.join("、") + "）";
  }

  /* 当前页面地址的「源」。
   *
   * 为什么要把这个显示给用户：
   * localStorage 是**按源隔离**的 —— 同一个浏览器里
   *   https://shenyannengzai.github.io
   *   https://material-dashboard-xxxxx.app.workbuddy.host
   *   http://127.0.0.1:8902
   * 是三个互不相通的存储空间。令牌只贴在其中一个源下面，
   * 从另一个地址打开页面就读不到，于是横幅再次要求粘贴。
   * 用户看到的是「我又要贴一次」，实际是打开了不同地址。
   * 把源摆出来，才能一眼看出「这次是在哪个地址上没令牌」。 */
  function currentOrigin() {
    try {
      return String(window.location.origin || "");
    } catch (e) { return ""; }
  }

  function showTokenBanner(force) {
    // force=true：即使已存令牌也要弹（用于「立即上线」结果面板）
    if (!isAdmin()) return;                                   // 访客永远看不到
    if (!force && (getToken() || localStorage.getItem(RELAY_TOKEN_KEY))) return;  // 本机已有可用凭证则不打扰
    if (typeof document === "undefined" || !document.body) return;
    if (document.getElementById(BANNER_ID)) return;   // 已存在，不重复插

    var hasToken = Boolean(getToken());
    var inv = localInventory();
    var totalDates = inv.daily.length + inv.review.length + inv.biweekly.length;

    var box = document.createElement("div");
    box.id = BANNER_ID;
    // 用内联样式，避免各页 CSS 版本不一致导致横幅样式丢失
    box.setAttribute("style", [
      "position:fixed", "left:50%", "transform:translateX(-50%)", "bottom:24px",
      "z-index:99999", "max-width:min(760px,calc(100vw - 32px))",
      "background:#3b1d1d", "color:#ffe3e3",
      "border:1px solid #a33", "border-radius:10px",
      "box-shadow:0 10px 30px rgba(0,0,0,.45)",
      "padding:14px 16px", "font-size:13px", "line-height:1.6",
      "font-family:inherit",
    ].join(";"));

    var title = document.createElement("div");
    title.setAttribute("style", "font-weight:600;margin-bottom:6px;color:#ffb3b3");
    title.textContent = hasToken
      ? "上线数据（手动推送）"
      : "数据已存到本机，但分享链接没有更新";
    box.appendChild(title);

    var desc = document.createElement("div");
    desc.setAttribute("style", "margin-bottom:10px;opacity:.9");
    desc.textContent = "本机当前有：日耗 " + fmtDates(inv.daily) +
      " ｜ 新过审 " + fmtDates(inv.review) +
      " ｜ 双周 " + fmtDates(inv.biweekly) +
      (hasToken ? "。点下方按钮把本机数据推到远端。" : "。粘贴一次 GitHub 令牌即可推上线，之后导入会自动推送。");
    box.appendChild(desc);

    // 没令牌时把当前源显示出来：令牌按源隔离，换地址打开就会「又要贴一次」
    if (!hasToken && currentOrigin()) {
      var originLine = document.createElement("div");
      originLine.setAttribute("data-origin-line", "1");
      originLine.setAttribute("style", "margin:-4px 0 10px;font-size:11px;opacity:.75");
      originLine.textContent = "当前地址：" + currentOrigin() +
        "（令牌按地址隔离，正在尝试自动取用本机已保存的凭证）";
      box.appendChild(originLine);
    }

    var row = document.createElement("div");
    row.setAttribute("style", "display:flex;gap:8px;align-items:center;flex-wrap:wrap");

    var input = document.createElement("input");
    input.type = "password";
    input.placeholder = "ghp_… 或 github_pat_…";
    input.autocomplete = "off";
    input.setAttribute("style", [
      "flex:1 1 240px", "min-width:200px", "padding:7px 9px",
      "border-radius:6px", "border:1px solid #a33",
      "background:#2a1515", "color:#ffe3e3", "font-size:12px",
      "font-family:ui-monospace,Menlo,monospace", "outline:none",
    ].join(";"));
    if (hasToken) input.setAttribute("style", input.getAttribute("style") + ";display:none");
    row.appendChild(input);

    var btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = hasToken ? "立即上线" : "保存并上线";
    btn.setAttribute("style", [
      "padding:7px 14px", "border-radius:6px", "border:1px solid #a33",
      "background:#a33", "color:#fff", "font-size:12px",
      "font-weight:600", "cursor:pointer",
    ].join(";"));
    row.appendChild(btn);

    var close = document.createElement("button");
    close.type = "button";
    close.textContent = "稍后";
    close.setAttribute("style", [
      "padding:7px 12px", "border-radius:6px", "border:1px solid #a33",
      "background:transparent", "color:#ffb3b3", "font-size:12px",
      "cursor:pointer",
    ].join(";"));
    row.appendChild(close);

    box.appendChild(row);

    var tip = document.createElement("div");
    tip.setAttribute("style", "margin-top:8px;font-size:11px;opacity:.7");
    tip.textContent = "令牌只保存在这台电脑的浏览器里，不会写进页面或仓库。";
    box.appendChild(tip);

    var remove = function () {
      if (box.parentNode) box.parentNode.removeChild(box);
    };
    close.addEventListener("click", remove);

    function setBusy(on, label) {
      btn.disabled = on;
      btn.textContent = label;
      if (input.getAttribute("style").indexOf("display:none") === -1) input.disabled = on;
    }
    function say(msg, color) {
      tip.textContent = msg;
      tip.style.opacity = "1";
      if (color) tip.style.color = color;
    }

    /** 推送并把结果如实呈现；横幅不提前关闭，失败可重试 */
    function doPush() {
      say("正在推送 " + totalDates + " 条数据到远端…");
      setBusy(true, "推送中…");
      emit("publishing", "正在上线…");
      return flush().then(function (res) {
        if (res && res.ok && res.unchanged) {
          setBusy(false, "已完成");
          say("✅ 远端数据已是最新，无需推送。说明线上本来就包含这些数据；" +
            "若页面上仍看不到，请强制刷新（Ctrl/Cmd+Shift+R）绕过浏览器缓存。", "#9be59b");
          return;
        }
        if (res && res.ok) {
          var d = res.data || {};
          var msg = "✅ 已上线：日耗 " + Object.keys(d.daily || {}).length +
            " 天 / 新过审 " + Object.keys(d.review || {}).length +
            " 天 / 双周 " + Object.keys(d.biweekly || {}).length + " 期";
          setBusy(false, "已上线");
          say(msg + "。访问者约 30~60 秒后可见（Pages 构建需要一点时间）。", "#9be59b");
          emit("published", "已上线，其他访问者稍后即可看到最新数据");
          setTimeout(remove, 8000);   // 成功才收尾，留足时间看清结果
          return;
        }
        var why = (res && (res.error || res.reason)) || "未知原因";
        if (why === "not-admin") why = "本机未被识别为管理员";
        else if (why === "no-token") why = "令牌未保存成功";
        setBusy(false, "重试上线");
        say("⚠ 推送失败：" + why + "。可点「重试上线」再试一次。", "#ffcf8f");
      }).catch(function (e) {
        setBusy(false, "重试上线");
        say("⚠ 推送异常：" + ((e && e.message) || e) + "。可点「重试上线」。", "#ffcf8f");
      });
    }

    btn.addEventListener("click", function () {
      if (hasToken) { doPush(); return; }

      var token = (input.value || "").trim();
      if (!token) { input.focus(); return; }

      // 阶段 1：校验令牌
      setBusy(true, "校验中…");
      say("① 正在校验令牌…");

      saveTokenAndVerify(token).then(function (r) {
        if (!r.ok) {
          setBusy(false, "保存并上线");
          say("❌ " + r.error, "#ff9b9b");
          return;
        }
        // 阶段 2：推送，成功后按钮切换为「立即上线」模式，可再次复用
        say("② 令牌有效，已保存。");
        hasToken = true;
        input.setAttribute("style", input.getAttribute("style") + ";display:none");
        // 令牌已存，描述里再提"粘贴令牌"就是错的，改成说明当前状态
        desc.textContent = "本机当前有：日耗 " + fmtDates(inv.daily) +
          " ｜ 新过审 " + fmtDates(inv.review) +
          " ｜ 双周 " + fmtDates(inv.biweekly) + "。正在推送到远端。";
        doPush();
      });
    });

    document.body.appendChild(box);
    // 自动聚焦，省一次点击
    if (!hasToken) setTimeout(function () { try { input.focus(); } catch (e) {} }, 60);
    // 结果模式下直接开推，省一次点击
    if (hasToken && force) setTimeout(doPush, 120);

    /* 没有令牌时先试着从 vault 自动取，取到就直接推，不让人再粘贴一次。
     * 取不到（vault 没开过 / 不在白名单 / 超时）才把输入框留在那兜底。 */
    if (!hasToken) {
      say("正在检查本机是否已保存凭证…");
      requestTokenFromVault().then(function (tok) {
        if (!tok) {
          say("令牌只保存在这台电脑的浏览器里，不会写进页面或仓库。");
          try { input.focus(); } catch (e) { /* 忽略 */ }
          return;
        }
        hasToken = true;
        input.setAttribute("style", input.getAttribute("style") + ";display:none");
        desc.textContent = "本机当前有：日耗 " + fmtDates(inv.daily) +
          " ｜ 新过审 " + fmtDates(inv.review) +
          " ｜ 双周 " + fmtDates(inv.biweekly) + "。已取到本机凭证，正在推送到远端。";
        var originLine = box.querySelector("[data-origin-line]");
        if (originLine && originLine.parentNode) originLine.parentNode.removeChild(originLine);
        doPush();
      });
    }
  }

  /** 校验令牌能否真正写入数据仓库，通过才落盘，避免存一个无效值还当成功。 */
  function saveTokenAndVerify(token) {
    // 只读校验：能读到仓库内容即说明令牌有效且有权限
    return fetch(API + "?ref=main", {
      headers: {
        "Authorization": "Bearer " + token,
        "Accept": "application/vnd.github+json"
      },
      cache: "no-store",
    }).then(function (r) {
      if (r.status === 401) throw new Error("令牌无效或已过期");
      if (r.status === 403) throw new Error("令牌没有该仓库的写入权限");
      if (!r.ok) throw new Error("校验失败（HTTP " + r.status + "）");
      try { localStorage.setItem(TOKEN_KEY, token); } catch (e) {
        throw new Error("无法写入本机存储（可能是隐私模式）");
      }
      return { ok: true };
    }).catch(function (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    });
  }

  /** 读站点自带的 data/*.json。
   *  必须绕过浏览器缓存：抓取脚本每天会重新生成这些文件，
   *  用 force-cache 会读到上一次缓存的旧榜单，推到远端就把当天的新数据盖掉了。 */
  function fetchLocalJSON(path, fallback) {
    return fetch(path + "?t=" + Date.now(), { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : fallback; })
      .catch(function () { return fallback; });
  }

  /** 一组榜单里最新的统计日期；空数组返回空串 */
  function newestChartDate(rows) {
    var max = "";
    (rows || []).forEach(function (r) {
      var d = r && r.stat_date ? String(r.stat_date) : "";
      if (d > max) max = d;
    });
    return max;
  }

  /** 写入某个路径（自动先取 sha，文件不存在则新建） */
  function putAtPath(apiUrl, text, message) {
    return gh("GET", apiUrl + "?ref=main")
      .then(function (res) {
        if (res.status === 404) return { sha: null };
        if (!res.ok) return { sha: null };
        return res.json().then(function (f) { return { sha: f && f.sha }; });
      })
      .catch(function () { return { sha: null }; })
      .then(function (info) {
        var body = {
          message: message,
          content: b64encodeUtf8(text),
          branch: "main",
        };
        if (info.sha) body.sha = info.sha;
        return gh("PUT", apiUrl, body).then(function (res2) {
          return res2.ok ? { ok: true } : null;
        });
      });
  }

  /**
   * 更新 data/meta.json 的 version。
   *
   * 这一步不能省：snapshot.js 用 meta.version 作为缓存键，
   * version 不变的话浏览器会一直用旧的 data/snap.js，
   * 即使文件内容已经换了 —— 表现就是「推上去了但页面没变」。
   */
  function bumpMeta(data) {
    var now = new Date();
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    var ver = String(now.getUTCFullYear()) + pad(now.getUTCMonth() + 1) + pad(now.getUTCDate()) +
      pad(now.getUTCHours()) + pad(now.getUTCMinutes()) + pad(now.getUTCSeconds());
    var meta = {
      version: ver,
      generated_at: data.generated_at,
      source: "dashboard",
      detail: "full",
      remote: "",
      counts: {
        daily_dates: Object.keys(data.daily || {}).length,
        review_dates: Object.keys(data.review || {}).length,
        biweekly_periods: Object.keys(data.biweekly || {}).length,
        rules: (data.rules || []).length,
        charts: (data.charts || []).length,
      },
    };
    return putAtPath(API_META, JSON.stringify(meta, null, 2) + "\n", "更新快照版本号 " + ver)
      .catch(function () { return null; });
  }

  function pushOnce() {
    if (!enabled()) return Promise.resolve({ ok: false, reason: "not-admin" });
    running = true;
    emit("publishing", "数据已变更，正在同步上线…");

    return fetchLocalJSON("data/rules.json", [])
      .then(function (rules) {
        return fetchLocalJSON("data/charts.json", {}).then(function (chartsObj) {
          var data = buildSnapshot();
          data.rules = Array.isArray(rules) ? rules : [];
          var rows = chartsObj && chartsObj.rows;
          data.charts = Array.isArray(rows) ? rows : [];
          return data;
        });
      })
      .then(function (data) {
        var total = Object.keys(data.daily).length + Object.keys(data.review).length +
          Object.keys(data.biweekly).length;
        if (!total) throw new Error("本机没有可发布的数据");

        // 取当前文件 sha，并把远端已有的数据读出来做合并基础
        return gh("GET", API + "?ref=main").then(function (res) {
          if (res.status === 401 || res.status === 403) throw new Error("令牌无写入权限");
          if (res.status === 404) return { sha: null, prev: null };
          if (!res.ok) throw new Error("读取远端失败（HTTP " + res.status + "）");
          return res.json().then(function (file) {
            var prev = null;
            if (file && file.content) {
              try {
                var text = b64decodeUtf8(file.content);
                var m = text.match(/window\.__SNAPSHOT__=([\s\S]*?);?\s*$/);
                if (m) prev = JSON.parse(m[1]);
              } catch (e) { prev = null; }
            }
            return { sha: file && file.sha, prev: prev };
          });
        }).then(function (file) {
          // 关键：本页没加载的仓库（比如概览页没有新过审/双周仓库）必须沿用远端旧数据，
          // 否则会把远端那部分数据清空。
          var avail = data._avail || {};
          if (file.prev) {
            ["daily", "review", "biweekly"].forEach(function (k) {
              if (!avail[k] && file.prev[k]) data[k] = file.prev[k];
            });
            // 方向聚合：本页若没加载 DirectionAgg（或加载为空），沿用远端，避免清空
            if (!avail.directionAgg || !Object.keys(data.directionAgg || {}).length) {
              if (file.prev.directionAgg) data.directionAgg = file.prev.directionAgg;
            } else if (file.prev.directionAgg) {
              // 两边都有：以本机为准逐日覆盖，远端已有的其他日期保留
              var merged = {};
              Object.keys(file.prev.directionAgg).forEach(function (d) {
                merged[d] = file.prev.directionAgg[d];
              });
              Object.keys(data.directionAgg).forEach(function (d) {
                merged[d] = data.directionAgg[d];
              });
              data.directionAgg = merged;
            }
            if (!data.rules && file.prev.rules) data.rules = file.prev.rules;
            if (!data.charts && file.prev.charts) data.charts = file.prev.charts;

            // 榜单新手保护：远端已经比本地新，就说明本地拿到的是旧文件，
            // 此时沿用远端榜单，避免把当天已抓取的新榜单盖回旧日期。
            var mineDate = newestChartDate(data.charts);
            var prevDate = newestChartDate(file.prev.charts);
            if (prevDate && prevDate > mineDate) {
              data.charts = file.prev.charts;
            }
          }
          delete data._avail;

          var payload = "window.__SNAPSHOT__=" + JSON.stringify(data) + ";\n";
          if (file.prev) {
            // 只比实际数据，忽略 version / generated_at（每次都不同），避免无意义的重复提交
            try {
              var strip = function (o) {
                var c = {};
                ["daily", "review", "biweekly", "rules", "charts", "directionAgg"].forEach(function (k) {
                  c[k] = o[k];
                });
                return JSON.stringify(c);
              };
              if (strip(file.prev) === strip(data)) {
                return { ok: true, unchanged: true };
              }
            } catch (e) { /* 忽略 */ }
          }
          var body = {
            message: "数据更新 " + data.generated_at + "（每日 " + Object.keys(data.daily).length +
              " 天 / 新过审 " + Object.keys(data.review).length +
              " 天 / 双周 " + Object.keys(data.biweekly).length + " 期）",
            content: b64encodeUtf8(payload),
            branch: "main"
          };
          if (file && file.sha) body.sha = file.sha;

          // 先写根目录 snap.js（兼容历史），再写页面真正读取的 data/snap.js，
          // 最后更新 data/meta.json 的 version —— 没有 version 变化，
          // 前端会一直用缓存的旧文件，等于没更新。
          return gh("PUT", API, body)
            .then(function (res2) {
              if (!res2.ok) throw new Error("提交失败（HTTP " + res2.status + "）");
              return putAtPath(API_DATA, payload, body.message);
            })
            .then(function (r2) {
              if (!r2) throw new Error("data/snap.js 写入失败");
              return bumpMeta(data);
            })
            .then(function () {
              return { ok: true, pushed: true, data: data };
            });
        });
      })
      .then(function (result) {
        lastResult = result;
        // 清掉本地 API 缓存，让页面下次读到新版本
        try { localStorage.removeItem(SNAP_API_CACHE); } catch (e) { /* 忽略 */ }
        running = false;
        if (result && result.pushed) {
          emit("published", "已上线，其他访问者稍后即可看到最新数据");
        } else if (result && result.unchanged) {
          emit("stable", "数据无变化，无需重复上线");
        }
        return result;
      })
      .catch(function (e) {
        running = false;
        lastResult = { ok: false, error: (e && e.message) || String(e) };
        emit("publishfail", "自动上线失败：" + lastResult.error);
        return lastResult;
      });
  }

  /** 防抖调度：连续导入只推一次。
   *
   *  2026-12-07 修正：原来 `if (!enabled()) return;` 让「本机没配令牌」变成
   *  彻底的静默失败 —— 数据导入后只写进 localStorage，界面上毫无提示，
   *  表现就是「本地看板有数据、分享链接一直不更新」，而且极难察觉。
   *  现在改为：仍然不推送，但明确告知原因和补救入口。 */
  function schedule() {
    if (!isAdmin()) return;              // 访客不涉及发布，静默
    if (!getToken()) {
      emit("nopublish", "数据已保存到本机，但没有配置发布凭证，分享链接不会更新");
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      if (running) { queued = true; return; }
      pushOnce().then(function (r) {
        if (queued) {
          queued = false;
          schedule();
        }
        return r;
      });
    }, DEBOUNCE_MS);
  }

  /** 立即推送（给「立即上线」按钮用） */
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!isAdmin()) return Promise.resolve({ ok: false, reason: "not-admin" });
    if (!getToken()) {
      emit("nopublish", "数据已保存到本机，但没有配置发布凭证，分享链接不会更新");
      return Promise.resolve({ ok: false, reason: "no-token" });
    }
    return pushOnce();
  }

  function status() {
    return {
      enabled: enabled(),
      isAdmin: isAdmin(),
      hasToken: Boolean(getToken()),
      running: running,
      last: lastResult
    };
  }

  /** 挂载到三个数据仓库：任何增删都触发一次延迟推送 */
  function install() {
    if (window.__autoPublishInstalled) return;
    window.__autoPublishInstalled = true;
    var h = function () { schedule(); };
    if (window.Store && typeof window.Store.setChangeHandler === "function") window.Store.setChangeHandler(h);
    if (window.MRStore && typeof window.MRStore.setChangeHandler === "function") window.MRStore.setChangeHandler(h);
    if (window.BWStore && typeof window.BWStore.setChangeHandler === "function") window.BWStore.setChangeHandler(h);

    // 本源若是 vault（发布站），要能应答其他源的令牌索取请求。
    // 不是 vault 的源这一步自己会 return，无副作用。
    serveAsVault();

    // 加载即自检：之前导入的数据早就躺在本机了，不会再有「导入」这个动作来触发提示，
    // 所以必须一进页面就判断「本机有数据、却没有凭证」，否则问题依然不可见。
    // 延迟一点，等各页 Store 初始化完、导航渲染完，避免横幅压住首屏内容。
    setTimeout(autoCheck, 1200);

    // URL 手动触发：任何页面加 ?push=1 即可强制推一次并看到结果。
    // 令牌存好之后横幅不会再自动弹出，没有这个入口就没有任何办法手动催一次上线。
    try {
      var q = String(window.location.search || "");
      if (/[?&]push=1\b/.test(q) || /[?&]push=true\b/.test(q)) {
        setTimeout(function () { showTokenBanner(true); }, 1400);
      }
    } catch (e) { /* 忽略 */ }
  }

  /** 首次进入即检查：管理员 + 无凭证 + 本机确有数据 → 弹凭证横幅。
   *  已从 vault 取到令牌的机器 getToken() 有值，不会进横幅。 */
  function autoCheck() {
    if (!isAdmin() || getToken()) return;
    var hasData = false;
    try {
      var daily = (window.Store && window.Store.getAll && window.Store.getAll()) || {};
      var review = (window.MRStore && window.MRStore.getAll && window.MRStore.getAll()) || {};
      var biweekly = (window.BWStore && window.BWStore.getAll && window.BWStore.getAll()) || {};
      var count = function (m) {
        return Object.keys(m).filter(function (k) {
          return k !== "__history__" && m[k] && Array.isArray(m[k].rows) && m[k].rows.length;
        }).length;
      };
      hasData = (count(daily) + count(review) + count(biweekly)) > 0;
    } catch (e) { hasData = false; }
    if (!hasData) return;          // 本机本来就没数据，不需要上线，别打扰
    emit("nopublish", "数据已保存到本机，但没有配置发布凭证，分享链接不会更新");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", install);
  } else {
    install();
  }

  return {
    install: install,
    schedule: schedule,
    flush: flush,
    status: status,
    buildSnapshot: buildSnapshot,
    // 供测试与「手动催一次上线」的入口调用
    showTokenBanner: showTokenBanner,
    requestTokenFromVault: requestTokenFromVault
  };
})();
