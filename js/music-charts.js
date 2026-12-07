/**
 * 创意灵感 · 音乐榜单（独立模块）
 * 数据来源：云端 music_chart 表；云端停用时回落到发布快照 data/charts.json。
 * 五大平台各自的总榜 / 飙升榜，近七天（含当日），每日 9:00 更新。
 * 点击歌曲名可在页面内试听，无试听源时跳转平台搜索。
 */
(function () {
  "use strict";

  var toastEl = document.getElementById("toast");
  var toastTimer = null;
  var cloud = null;

  var lastUpdated = document.getElementById("lastUpdated");
  var syncBadge = document.getElementById("syncBadge");
  var syncBadgeText = document.getElementById("syncBadgeText");

  var chartBody = document.getElementById("chartBody");
  var platformTabs = document.getElementById("platformTabs");
  var chartDateSelect = document.getElementById("chartDateSelect");
  var chartRuleExample = document.getElementById("chartRuleExample");

  var previewEl = document.getElementById("songPreview");
  var previewClose = document.getElementById("songPreviewClose");
  var previewTitle = document.getElementById("songPreviewTitle");
  var previewArtist = document.getElementById("songPreviewArtist");
  var previewPlayer = document.getElementById("songPreviewPlayer");
  var previewTip = document.getElementById("songPreviewTip");
  var previewLink = document.getElementById("songPreviewLink");
  var previewToken = 0;
  var previewObjectUrl = null;

  var PLATFORMS = [
    { key: "汽水音乐", label: "汽水音乐", color: "#2563eb" },
    { key: "QQ音乐", label: "QQ音乐", color: "#0d9488" },
    { key: "网易云音乐", label: "网易云音乐", color: "#db2777" },
    { key: "酷狗音乐", label: "酷狗音乐", color: "#d97706" },
    { key: "抖音音乐", label: "抖音音乐", color: "#dc2626" }
  ];

  var chartState = {
    date: null,
    rows: [],
    platform: PLATFORMS[0].key
  };

  function showToast(msg, isError) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = isError ? "toast error" : "toast";
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3600);
  }

  function esc(s) {
    return window.Utils ? window.Utils.escapeHtml(s) : String(s == null ? "" : s);
  }

  /* ---------------- 数据拉取 ---------------- */

  function initCloud() {
    if (!window.WorkBuddyCloud || typeof window.WorkBuddyCloud.createWorkBuddyCloud !== "function") return null;
    return window.WorkBuddyCloud.createWorkBuddyCloud({
      endpoint: "https://material-dashboard-97048.app.workbuddy.host",
      oauthRelayBaseUrl: "https://www.workbuddy.cn/v2/as/genie-baas/oauth",
      publishableKey: "wbpk_kuUFBppL85PvwGtqsmT62W_yEJrcIC0ApJuaH0enOjXs8u4JZe8p4wn"
    });
  }

  function setBadge(kind) {
    if (!syncBadge) return;
    syncBadge.className = "sync-badge sync-" + (kind || "cloud");
    if (syncBadgeText) {
      syncBadgeText.textContent = {
        cloud: "实时共享", local: "仅本地", syncing: "同步中", error: "同步异常",
        snapshot: "静态快照", live: "实时数据", publishing: "同步上线中"
      }[kind] || "实时共享";
    }
  }

  /** 榜单表暂无静态快照时，云端失败保持快照徽标，不误报为同步异常 */
  function badgeOnChartFail() {
    if (window.Cloud && typeof window.Cloud.isSnapshot === "function" && window.Cloud.isSnapshot()) return;
    setBadge("error");
  }

  /** 云端读不到榜单时回落：先取专用的 charts.json（约 36KB），
   *  再退到合并包 snap.js（约 920KB，含全部底表，仅当 charts.json 缺失时才用）。
   *  之前一律走 snap.js —— 为了看个榜单要多下 900KB，公网上首屏要等十几秒。 */
  function chartsFromSnapshot() {
    return fetch("data/charts.json?_t=" + Date.now(), { cache: "no-store", credentials: "same-origin" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var rows = d && d.rows;
        if (Array.isArray(rows) && rows.length) return rows;
        // 兜底：合并数据包
        if (!window.Snapshot || typeof window.Snapshot.loadCharts !== "function") return [];
        return window.Snapshot.loadCharts().then(function (r2) { return r2 || []; }).catch(function () { return []; });
      })
      .catch(function () {
        if (!window.Snapshot || typeof window.Snapshot.loadCharts !== "function") return [];
        return window.Snapshot.loadCharts().then(function (r2) { return r2 || []; }).catch(function () { return []; });
      });
  }

  async function pullChartRows() {
    // 云端已停用：榜单直接读发布快照 data/charts.json
    if (window.Cloud && typeof window.Cloud.isLocalMode === "function" && window.Cloud.isLocalMode()) {
      return chartsFromSnapshot();
    }
    if (!cloud) cloud = initCloud();
    if (!cloud || !cloud.database) {
      badgeOnChartFail();
      return chartsFromSnapshot();
    }
    var query = cloud.database.from("music_chart").select("*").order("stat_date", { ascending: false });
    var result = await query;
    if (result && result.error) {
      badgeOnChartFail();
      return chartsFromSnapshot();
    }
    setBadge("cloud");
    return result && result.data ? result.data : [];
  }

  function chartDates(rows) {
    var set = {};
    (rows || []).forEach(function (r) { if (r.stat_date) set[r.stat_date] = 1; });
    return Object.keys(set).sort(function (a, b) { return b.localeCompare(a); }).slice(0, 7);
  }

  /* ---------------- 平台次级导航 ---------------- */

  function renderPlatformTabs() {
    if (!platformTabs) return;
    platformTabs.innerHTML = PLATFORMS.map(function (p) {
      var on = p.key === chartState.platform;
      return '<button class="tab' + (on ? ' tab-active' : '') + '" type="button" ' +
        'role="tab" aria-selected="' + (on ? 'true' : 'false') + '" ' +
        'data-platform-tab="' + esc(p.key) + '">' + esc(p.label) + '</button>';
    }).join("");
  }

  if (platformTabs) {
    platformTabs.addEventListener("click", function (event) {
      var target = event.target;
      while (target && target !== platformTabs &&
             !(target.classList && target.classList.contains("tab"))) {
        target = target.parentNode;
      }
      if (!target || target === platformTabs || !target.classList.contains("tab")) return;
      var key = target.getAttribute("data-platform-tab");
      if (!key || key === chartState.platform) return;
      chartState.platform = key;
      renderPlatformTabs();
      renderChartTable();
    });
  }

  /* ---------------- 榜单表格 ---------------- */

  /** 渲染单个榜单（总榜/飙升榜）的表格，返回 HTML 字符串 */
  function buildChartBlock(rec, platform, chartType, date) {
    var label = chartType === "total" ? "总榜" : "飙升榜";
    var songs = rec && Array.isArray(rec.songs) ? rec.songs : [];
    var head = '<div class="subchart-head"><span class="subchart-title">' +
      '<i class="subchart-dot" style="background:' + esc(platform.color) + '"></i>' + label + '</span>' +
      '<span class="subchart-meta">' + (rec && rec.source ? esc(rec.source) + ' · ' : '') +
      '共 ' + songs.length + ' 首' + '</span></div>';
    if (!songs.length) {
      return '<div class="subchart">' + head +
        '<div class="empty-state">日期 ' + date + ' 该榜单未抓取到数据</div></div>';
    }
    var bodyRows = songs.map(function (s, i) {
      var rank = Number(s.rank) || (i + 1);
      return '<tr>' +
        '<td class="rank-cell"><span class="rank' + (rank <= 3 ? " rank-" + rank : "") + '">' + rank + '</span></td>' +
        '<td class="material-name-cell"><button type="button" class="song-name-btn" ' +
          'title="点击预览/试听"' +
          ' data-title="' + esc(s.title) + '"' +
          ' data-artist="' + esc(s.artist || "") + '"' +
          ' data-platform="' + esc(platform.key) + '"' +
          ' data-url="' + esc(s.play_url || "") + '"' +
          ' data-audio="' + esc(s.preview_url || "") + '">' + esc(s.title) + '</button></td>' +
        '<td>' + esc(s.artist || "—") + '</td>' +
        '</tr>';
    }).join("");
    return '<div class="subchart">' + head +
      '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr><th class="rank-cell">排名</th><th>歌曲</th><th>歌手</th></tr></thead>' +
        '<tbody>' + bodyRows + '</tbody>' +
      '</table></div></div>';
  }

  function renderChartTable() {
    if (!chartBody) return;
    var rows = chartState.rows || [];
    var dates = chartDates(rows);
    var date = chartState.date && dates.indexOf(chartState.date) !== -1
      ? chartState.date : dates[0];
    chartState.date = date || null;
    if (chartDateSelect && date) chartDateSelect.value = date;

    if (!rows.length || !date) {
      chartBody.innerHTML = '<div class="empty-state"><strong>暂无榜单数据</strong>' +
        '榜单尚未生成，请确认每日 9:00 的抓取任务已运行，或手动执行抓取脚本。</div>';
      if (chartRuleExample) chartRuleExample.textContent = "榜单数据每日 9:00 自动更新一次，当前暂无数据。";
      return;
    }

    // 平台次级导航：只展示当前选中平台的总榜与飙升榜
    var platform = PLATFORMS.filter(function (p) { return p.key === chartState.platform; })[0] || PLATFORMS[0];
    if (!platform) {
      chartBody.innerHTML = '<div class="empty-state">暂无平台配置</div>';
      return;
    }
    var totalRec = rows.filter(function (r) {
      return r.stat_date === date && r.platform === platform.key && r.chart_type === "total";
    })[0];
    var risingRec = rows.filter(function (r) {
      return r.stat_date === date && r.platform === platform.key && r.chart_type === "rising";
    })[0];
    var html = '<section class="platform-charts">' +
      '<div class="subchart-grid">' +
        buildChartBlock(totalRec, platform, "total", date) +
        buildChartBlock(risingRec, platform, "rising", date) +
      '</div>' +
    '</section>';
    chartBody.innerHTML = '<div class="chart-meta-line">榜单日期：' + date +
      ' · ' + esc(platform.label) + ' 总榜 / 飙升榜各取前十</div>' + html;

    if (chartRuleExample) {
      chartRuleExample.textContent = "近七天可查日期：" + dates.join("、") +
        "。榜单数据每日 9:00 自动更新，当前展示 " + date + " 的数据。";
    }

    if (chartDateSelect) {
      chartDateSelect.min = dates[dates.length - 1] || "";
      chartDateSelect.max = dates[0] || "";
    }
  }

  /* ---------------- 歌曲预览 / 试听 ---------------- */

  function fallbackPlayUrl(platform, title, artist) {
    var kw = String(title || "");
    var q = encodeURIComponent(kw + (artist ? " " + artist : ""));
    if (platform === "汽水音乐") return "https://www.qishui.com/search/" + encodeURIComponent(kw);
    if (platform === "QQ音乐") return "https://y.qq.com/n/ryqq/search?w=" + q;
    if (platform === "网易云音乐") return "https://music.163.com/#/search/m/?s=" + q + "&type=1";
    if (platform === "抖音音乐") return "https://www.douyin.com/search/" + encodeURIComponent(kw);
    return "https://www.kugou.com/yy/html/search.html#searchType=song&searchKeyWord=" + encodeURIComponent(kw);
  }

  function releasePreviewAudio() {
    previewToken += 1; // 使尚未完成的异步加载失效
    var old = previewPlayer && previewPlayer.querySelector("audio");
    if (old) { try { old.pause(); old.currentTime = 0; } catch (e) { /* noop */ } }
    if (previewObjectUrl) {
      try { URL.revokeObjectURL(previewObjectUrl); } catch (e) { /* noop */ }
      previewObjectUrl = null;
    }
    if (previewPlayer) previewPlayer.innerHTML = "";
  }

  function closeSongPreview() {
    if (!previewEl || previewEl.hidden) return;
    releasePreviewAudio();
    previewEl.hidden = true;
    document.body.style.overflow = "";
  }

  function openSongPreview(btn) {
    if (!previewEl) return;
    var title = btn.getAttribute("data-title") || "";
    var artist = btn.getAttribute("data-artist") || "";
    var platform = btn.getAttribute("data-platform") || "";
    var audioUrl = btn.getAttribute("data-audio") || "";
    var playUrl = btn.getAttribute("data-url") || fallbackPlayUrl(platform, title, artist);

    releasePreviewAudio();
    var token = previewToken;
    if (previewTitle) previewTitle.textContent = title;
    if (previewArtist) previewArtist.textContent = (artist ? artist + " · " : "") + platform;
    if (previewTip) previewTip.hidden = true;

    function attachAudio(src) {
      var audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "auto";
      audio.setAttribute("referrerpolicy", "no-referrer");
      audio.src = src;
      audio.addEventListener("error", function () {
        if (token !== previewToken || !previewTip) return;
        previewTip.textContent = "当前歌曲暂不支持站内试听，可前往平台收听。";
        previewTip.hidden = false;
      });
      if (previewPlayer) previewPlayer.appendChild(audio);
    }

    if (audioUrl && previewPlayer) {
      // 汽水/抖音 CDN 对来源页有防盗链：先无来源抓取，再转成本地 blob 播放
      if (/douyinvod\.com/.test(audioUrl) && typeof fetch === "function") {
        if (previewTip) {
          previewTip.textContent = "正在加载试听…";
          previewTip.hidden = false;
        }
        fetch(audioUrl, { referrerPolicy: "no-referrer" })
          .then(function (resp) {
            if (!resp.ok) throw new Error("HTTP " + resp.status);
            return resp.blob();
          })
          .then(function (blob) {
            if (token !== previewToken) return;
            previewObjectUrl = URL.createObjectURL(blob);
            if (previewTip) previewTip.hidden = true;
            attachAudio(previewObjectUrl);
          })
          .catch(function () {
            if (token !== previewToken || !previewTip) return;
            previewTip.textContent = "试听加载失败，可前往平台收听。";
            previewTip.hidden = false;
          });
      } else {
        attachAudio(audioUrl);
      }
    } else if (previewTip) {
      previewTip.textContent = "当前平台暂不支持站内试听，已为你准备官方试听入口。";
      previewTip.hidden = false;
    }
    if (previewLink) {
      previewLink.href = playUrl || "#";
      previewLink.textContent = "前往" + (platform || "平台") + "试听 ↗";
    }
    previewEl.hidden = false;
    document.body.style.overflow = "hidden";
    if (previewClose) previewClose.focus();
  }

  if (chartBody) {
    chartBody.addEventListener("click", function (event) {
      var target = event.target;
      while (target && target !== chartBody && !(target.classList && target.classList.contains("song-name-btn"))) {
        target = target.parentNode;
      }
      if (target && target !== chartBody && target.classList && target.classList.contains("song-name-btn")) {
        event.preventDefault();
        openSongPreview(target);
      }
    });
  }
  if (previewClose) previewClose.addEventListener("click", closeSongPreview);
  if (previewEl) {
    previewEl.addEventListener("click", function (event) {
      if (event.target === previewEl) closeSongPreview();
    });
  }
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closeSongPreview();
  });

  /* ---------------- 载入 ---------------- */

  async function loadCharts() {
    if (!chartBody) return;
    chartBody.innerHTML = '<div class="empty-state">正在加载榜单数据…</div>';
    var rows = await pullChartRows();
    chartState.rows = rows;
    var dates = chartDates(rows);
    if (chartDateSelect && dates.length) {
      chartDateSelect.min = dates[dates.length - 1];
      chartDateSelect.max = dates[0];
    }
    renderChartTable();
  }

  if (chartDateSelect) {
    chartDateSelect.addEventListener("change", function () {
      chartState.date = this.value || null;
      renderChartTable();
    });
  }

  /* ---------------- 云端状态 ---------------- */

  function onCloudChange(status) {
    var kind = status && status.kind ? status.kind : "cloud";
    setBadge(kind);
    if (lastUpdated) {
      lastUpdated.textContent = "数据更新：" + (status && status.message ? status.message : "已加载数据");
    }
  }

  /* ---------------- 启动 ---------------- */

  // 榜单数据只来自 charts.json / snap.js，与 Cloud 的底表无关。
  // 所以立刻开始读榜单，不能等 Cloud.bootstrap ——
  // 公网上 bootstrap 要拉 daily.json / review.json 等几百 KB 底表，
  // 实测要 20 秒以上，之前把 loadCharts 挂在它后面，页面就长时间空白。
  renderPlatformTabs();
  loadCharts();

  // Cloud 只用来更新顶部状态徽标，晚点到不影响榜单展示
  if (window.Cloud && typeof window.Cloud.bootstrap === "function") {
    window.Cloud.bootstrap(onCloudChange).then(function (result) {
      if (result && result.error) {
        showToast("云端连接失败：" + result.error + "，当前显示静态快照数据。", true);
      }
    }).catch(function () { /* 忽略：榜单已经渲染出来了 */ });
  }

  // 榜单每日只更新一次，页面停留时每 5 分钟静默刷新即可
  setInterval(function () { loadCharts(); }, 300000);
})();
