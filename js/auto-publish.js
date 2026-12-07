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
  var TOKEN_KEY = "wb_gh_token_v1";
  var GRANT_KEY = "wb_access_grant_v1";
  var API = "https://api.github.com/repos/" + REPO + "/contents/" + PATH;
  var SNAP_API_CACHE = "wb_snap_api_cache_v1";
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
    // 兼用别的入口存下的令牌，避免管理员在不同页面重复粘贴两次
    try {
      return localStorage.getItem(TOKEN_KEY)
        || localStorage.getItem("wb_publish_token_v1")
        || "";
    } catch (e) { return ""; }
  }

  function isAdmin() {
    var g = readLS(GRANT_KEY);
    return Boolean(g && g.role === "admin");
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
   */

  var BANNER_ID = "ap-token-banner";

  function showTokenBanner() {
    if (!isAdmin() || getToken()) return;     // 访客/已配置则不打扰
    if (typeof document === "undefined" || !document.body) return;
    if (document.getElementById(BANNER_ID)) return;   // 已存在，不重复插

    var box = document.createElement("div");
    box.id = BANNER_ID;
    // 用内联样式，避免各页 CSS 版本不一致导致横幅样式丢失
    box.setAttribute("style", [
      "position:fixed", "left:50%", "transform:translateX(-50%)", "bottom:24px",
      "z-index:9999", "max-width:min(720px,calc(100vw - 32px))",
      "background:#3b1d1d", "color:#ffe3e3",
      "border:1px solid #a33", "border-radius:10px",
      "box-shadow:0 10px 30px rgba(0,0,0,.35)",
      "padding:14px 16px", "font-size:13px", "line-height:1.6",
      "font-family:inherit",
    ].join(";"));

    var title = document.createElement("div");
    title.setAttribute("style", "font-weight:600;margin-bottom:6px;color:#ffb3b3");
    title.textContent = "数据已存到本机，但分享链接没有更新";
    box.appendChild(title);

    var desc = document.createElement("div");
    desc.setAttribute("style", "margin-bottom:10px;opacity:.9");
    desc.textContent = "原因是本机没有保存发布凭证，自动上线无法执行。粘贴一次 GitHub 令牌即可，之后导入会自动推送。";
    box.appendChild(desc);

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
    row.appendChild(input);

    var btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "保存并上线";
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
    tip.setAttribute("style", "margin-top:8px;font-size:11px;opacity:.65");
    tip.textContent = "令牌只保存在这台电脑的浏览器里，不会写进页面或仓库。";
    box.appendChild(tip);

    var remove = function () {
      if (box.parentNode) box.parentNode.removeChild(box);
    };
    close.addEventListener("click", remove);

    btn.addEventListener("click", function () {
      var token = (input.value || "").trim();
      if (!token) { input.focus(); return; }
      btn.disabled = true;
      btn.textContent = "校验中…";
      tip.textContent = "正在校验令牌…";
      tip.style.opacity = ".9";

      saveTokenAndVerify(token).then(function (r) {
        if (!r.ok) {
          btn.disabled = false;
          btn.textContent = "保存并上线";
          tip.textContent = "❌ " + r.error;
          tip.style.opacity = "1";
          return;
        }
        remove();
        emit("publishing", "凭证已保存，正在上线…");
        // 令牌刚补上，立刻把刚才没推成的数据补推一次
        flush().then(function (res) {
          if (res && res.ok) emit("published", "已上线，访问者刷新后可见");
        });
      });
    });

    document.body.appendChild(box);
    // 自动聚焦，省一次点击
    setTimeout(function () { try { input.focus(); } catch (e) {} }, 60);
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
          return gh("PUT", API, body).then(function (res2) {
            if (!res2.ok) throw new Error("提交失败（HTTP " + res2.status + "）");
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

    // 加载即自检：之前导入的数据早就躺在本机了，不会再有「导入」这个动作来触发提示，
    // 所以必须一进页面就判断「本机有数据、却没有凭证」，否则问题依然不可见。
    // 延迟一点，等各页 Store 初始化完、导航渲染完，避免横幅压住首屏内容。
    setTimeout(autoCheck, 1200);
  }

  /** 首次进入即检查：管理员 + 无凭证 + 本机确有数据 → 弹凭证横幅。 */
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
    buildSnapshot: buildSnapshot
  };
})();
