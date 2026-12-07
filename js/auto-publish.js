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
