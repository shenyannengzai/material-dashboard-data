/**
 * 非金币洞察：近7天单曲 TOP10 + 音乐榜单
 * 第一页取「每日 TOP20 追踪」底表：t-2~t-8 共 7 天，单曲方向按 CID 合并消耗降序。
 * 第二页取云端 music_chart 表：音乐榜单下按五大平台做次级导航，点击平台看该平台总榜/飙升榜，
 * 近七天（含当日），每日 9:00 更新。
 */
(function () {
  "use strict";

  var insightTabs = document.querySelectorAll(".insight-tabs .tab[data-insight-tab]");
  var insightPanels = document.querySelectorAll(".tab-content[data-insight-panel]");
  var toastEl = document.getElementById("toast");
  var toastTimer = null;
  var cloud = null;

  var singleTitle = document.getElementById("singleTitle");
  var singleSubtitle = document.getElementById("singleSubtitle");
  var singleBody = document.getElementById("singleBody");
  var singleRuleExample = document.getElementById("singleRuleExample");
  var lastUpdated = document.getElementById("lastUpdated");
  var syncBadge = document.getElementById("syncBadge");
  var syncBadgeText = document.getElementById("syncBadgeText");

  var chartBody = document.getElementById("chartBody");
  var platformTabs = document.getElementById("platformTabs");
  var chartDateSelect = document.getElementById("chartDateSelect");
  var chartDateControl = document.getElementById("chartDateControl");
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
    platform: PLATFORMS && PLATFORMS.length ? PLATFORMS[0].key : ""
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
  function money(n) {
    return window.Utils ? window.Utils.money(n) : "¥" + Number(n || 0).toFixed(2);
  }
  function wan(n) { return "¥" + ((Number(n) || 0) / 10000).toFixed(2) + "万"; }

  function ymd(d) {
    var p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }
  function shiftDate(s, days) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    if (!m) return "";
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    d.setDate(d.getDate() + days);
    return ymd(d);
  }

  /* ---------------- 页签切换 ---------------- */
  Array.prototype.forEach.call(insightTabs, function (tab) {
    tab.addEventListener("click", function () {
      var key = tab.getAttribute("data-insight-tab");
      Array.prototype.forEach.call(insightTabs, function (t) {
        var on = t === tab;
        t.classList.toggle("tab-active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
      });
      Array.prototype.forEach.call(insightPanels, function (p) {
        p.hidden = p.getAttribute("data-insight-panel") !== key;
      });
      // 日期筛选与其他看板一致：仅当前页签需要时显示在顶部，并复用自定义日历
      if (chartDateControl) chartDateControl.style.display = key === "charts" ? "" : "none";
      if (key === "charts") {
        if (window.DatePicker && typeof window.DatePicker.syncAll === "function") window.DatePicker.syncAll();
        loadCharts();
      }
    });
  });

  /* ---------------- 第一页：单曲素材 TOP10 ---------------- */

  /** 单曲方向：优先用取数逻辑修改器里的规则判定，规则未加载时用内置兜底 */
  function isSingleDirection(raw) {
    if (window.RuleEngine && typeof window.RuleEngine.isSingleDirection === "function") {
      return window.RuleEngine.isSingleDirection(raw);
    }
    var d = String(raw || "").trim();
    return d.indexOf("单曲") !== -1;
  }

  function cleanDir(raw) {
    if (window.RuleEngine && typeof window.RuleEngine.normalizeDirection === "function") {
      return window.RuleEngine.normalizeDirection(raw);
    }
    return String(raw || "").trim() || "未分类";
  }

  /** 可用日期（截至 t-2，按日期降序）；当日与 t-1 底表通常尚未更新 */
  function availableDates() {
    var end = shiftDate(ymd(new Date()), -2);
    var all = window.Store ? window.Store.getDates() : [];
    return all.filter(function (d) { return d && d <= end; })
      .sort(function (a, b) { return b.localeCompare(a); });
  }

  /**
   * 静态快照是否已经落地。
   *
   * Store 里一开始只有内置的 1 天种子数据（11-22），快照异步回来后才会补齐历史。
   * 用 Cloud 的快照状态判断，避免把「只有种子」误当成「真实只有 1 天数据」。
   */
  function snapshotReady() {
    try {
      if (window.Cloud && typeof window.Cloud.isSnapshot === "function" && window.Cloud.isSnapshot()) return true;
    } catch (e) { /* 忽略 */ }
    return false;
  }

  /** 把给定日期里的单曲素材按 CID 合并进 agg，返回命中的素材行数 */
  function aggregateSingle(dates, agg) {
    var hits = 0;
    (dates || []).forEach(function (date) {
      var rec = window.Store.getData(date);
      var rows = rec && rec.rows ? rec.rows : [];
      rows.forEach(function (r) {
        var dirRaw = window.RuleEngine && typeof window.RuleEngine.rawDirectionOf === "function"
          ? window.RuleEngine.rawDirectionOf(r)
          : (r["素材方向"] || r["方向"] || "");
        if (!isSingleDirection(dirRaw)) return;
        var cid = String(r["素材cid"] || r["素材CID"] || "").trim();
        if (!cid) return;
        var spend = Number(r["消耗"]) || 0;
        if (!agg[cid]) {
          agg[cid] = {
            cid: cid,
            name: r["素材名称"] || "",
            direction: cleanDir(dirRaw),
            spend: 0,
            count: 0
          };
        }
        agg[cid].spend += spend;
        agg[cid].count += 1;
        hits += 1;
      });
    });
    return hits;
  }

  function renderSingle() {
    if (!singleBody) return;
    var today = ymd(new Date());
    var start = shiftDate(today, -8);
    var end = shiftDate(today, -2);
    var allDates = availableDates();

    // 默认取 t-2 ~ t-8；若候选不足 10 条，自动向前扩展窗口（最多 30 天）补齐 TOP10
    var usedDates = allDates.filter(function (d) { return d >= start && d <= end; });
    var agg = {};
    aggregateSingle(usedDates, agg);
    var earlier = allDates.filter(function (d) { return d < start; }).slice(0, 30);
    for (var i = 0; i < earlier.length && Object.keys(agg).length < 10; i++) {
      if (aggregateSingle([earlier[i]], agg)) usedDates.push(earlier[i]);
    }
    usedDates.sort(function (a, b) { return b.localeCompare(a); });
    var windowStart = usedDates.length ? usedDates[usedDates.length - 1] : start;
    var windowEnd = usedDates.length ? usedDates[0] : end;

    if (singleTitle) singleTitle.textContent = "近7天单曲 TOP10";
    if (singleRuleExample) {
      singleRuleExample.textContent = "默认统计窗口 " + start + " ~ " + end +
        "（t=" + today + "）；本次命中 " + usedDates.length + " 天有数据，无数据的日期自动跳过" +
        (windowStart < start ? "；候选不足 10 条时已向前补齐至 " + windowStart : "") + "。";
    }
    if (singleSubtitle) {
      singleSubtitle.textContent = "单曲方向 · 同一 CID 跨天消耗累加 · 降序排名" +
        (lastUpdated && lastUpdated.textContent && lastUpdated.textContent !== "—"
          ? " · " + lastUpdated.textContent : "");
    }

    if (!usedDates.length) {
      singleBody.innerHTML = '<div class="empty-state"><strong>暂无统计数据</strong>' +
        '统计窗口 ' + start + " ~ " + end + ' 内暂无每日 TOP20 底表数据，请先在「每日 TOP20 追踪」导入。</div>';
      return;
    }

    // 快照还没落地时，Store 里只有内置的 1 天种子数据（11-22）。
    // 直接渲染会让新访客看到「命中 1 天 / 消耗 2.3 万」，几秒后才跳成「13 天 / 18.8 万」——
    // 数字先错后对，比多等一下更伤。这里先给骨架，等快照到了再渲染真数据。
    if (!snapshotReady() && usedDates.length < 3) {
      singleBody.innerHTML =
        '<div class="top10-skeleton" role="status" aria-live="polite">' +
          '<div class="top10-skeleton-bar"></div>' +
          '<div class="top10-skeleton-bar"></div>' +
          '<div class="top10-skeleton-bar"></div>' +
          '<div class="top10-skeleton-note">正在载入完整统计窗口…</div>' +
        "</div>";
      return;
    }

    var list = Object.keys(agg).map(function (k) { return agg[k]; })
      .sort(function (a, b) { return b.spend - a.spend; })
      .slice(0, 10);

    if (!list.length) {
      singleBody.innerHTML = '<div class="empty-state"><strong>暂无单曲素材</strong>' +
        '统计窗口内未发现单曲方向素材，请检查底表中的「素材方向」字段。</div>';
      return;
    }

    var max = list[0].spend || 1;
    var rowsHtml = list.map(function (it, i) {
      return '<tr>' +
        '<td class="rank-cell"><span class="rank' + (i < 3 ? " rank-" + (i + 1) : "") + '">' + (i + 1) + '</span></td>' +
        '<td class="cid-cell" title="' + esc(it.cid) + '">' + esc(it.cid) + '</td>' +
        '<td class="material-name-cell" title="' + esc(it.name) + '">' + esc(it.name) + '</td>' +
        '<td><span class="tag">' + esc(it.direction) + '</span></td>' +
        '<td class="spend-cell"><span class="spend-value">' + money(it.spend) + '</span>' +
          '<div class="spend-bar-track"><div class="spend-bar-fill" style="width:' +
          (it.spend / max * 100).toFixed(1) + '%"></div></div></td>' +
        '<td>' + wan(it.spend) + '</td>' +
        '</tr>';
    }).join("");

    var total = list.reduce(function (a, x) { return a + x.spend; }, 0);
    singleBody.innerHTML =
      '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr><th class="rank-cell">排名</th><th>素材CID</th><th>素材名称</th>' +
        '<th>方向</th><th class="spend-cell">消耗</th><th>消耗(万)</th></tr></thead>' +
        '<tbody>' + rowsHtml + '</tbody>' +
      '</table></div>' +
      '<div class="source-body" style="border-top:1px solid var(--border)">' +
        '<div class="source-row"><span class="source-label">统计日期</span><span>' +
          windowStart + " ~ " + windowEnd + '（命中 ' + usedDates.length + ' 天）</span></div>' +
        '<div class="source-row"><span class="source-label">TOP10 合计</span><span>' +
          money(total) + ' · ' + list.length + ' 条素材</span></div>' +
      '</div>';
  }

  /* ---------------- 第二页：音乐榜单 ---------------- */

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
      syncBadgeText.textContent = { cloud: "实时共享", local: "仅本地", syncing: "同步中", error: "同步异常", snapshot: "静态快照", live: "实时数据", publishing: "同步上线中" }[kind] || "实时共享";
    }
  }

  /** 榜单表暂无静态快照时，云端失败保持快照徽标，不误报为同步异常 */
  function badgeOnChartFail() {
    if (window.Cloud && typeof window.Cloud.isSnapshot === "function" && window.Cloud.isSnapshot()) return;
    setBadge("error");
  }

  /** 云端读不到榜单时回落到发布时携带的静态快照 */
  function chartsFromSnapshot() {
    if (!window.Snapshot || typeof window.Snapshot.loadCharts !== "function") return Promise.resolve([]);
    return window.Snapshot.loadCharts().then(function (rows) { return rows || []; }).catch(function () { return []; });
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

  /** 渲染音乐榜单下的平台次级导航，点击后只切换当前平台，不重新拉取云端数据 */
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
        '云端榜单尚未生成，请确认每日 9:00 的抓取任务已运行，或手动执行抓取脚本。</div>';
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

  /* ---------------- 云端数据轮询与刷新 ---------------- */
  var pollTimer = null;
  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      // 云端已停用：数据来自静态快照，无需轮询云端数据库
      if (window.Cloud && typeof window.Cloud.isLocalMode === "function" && window.Cloud.isLocalMode()) {
        // 本地模式跳过
      } else if (window.Cloud && typeof window.Cloud.pull === "function") {
        window.Cloud.pull({ silent: true }).then(function (r) {
          if (r && r.changed) renderSingle();
        });
      }
      var activePanel = document.querySelector('.tab-content[data-insight-panel]:not([hidden])');
      if (activePanel && activePanel.getAttribute("data-insight-panel") === "charts") loadCharts();
    }, 12000);
  }

  function onCloudChange(status) {
    var kind = status && status.kind ? status.kind : "cloud";
    setBadge(kind);
    if (lastUpdated) {
      lastUpdated.textContent = "数据更新：" + (status && status.message ? status.message : "已加载数据");
    }
    if (status && status.dataChanged) renderSingle();
  }

  /* ---------------- 启动 ---------------- */
  if (window.RuleEngine) window.RuleEngine.onChange(renderSingle);
  renderPlatformTabs();
  renderSingle();
  var ready = window.Cloud
    ? window.Cloud.bootstrap(onCloudChange)
    : Promise.resolve({});
  ready.then(function (result) {
    renderSingle();
    loadCharts(); // SDK 就绪后再读榜单表
    if (result && result.error) showToast("云端连接失败：" + result.error + "，当前显示本机数据。", true);
  }).catch(function () {
    loadCharts();
  });
  startPolling();
})();

/* ============================================================
 * 五平台音乐榜单（从选歌灵感页移回：那边只保留今日首选 5 首）
 *
 * 读同源 data/charts.json（约 36KB），不走 920KB 的 snap.js。
 * 汽水榜的 preview_url 是可播直链，试听复用页面已有的 #songPreview 浮层。
 * ============================================================ */
(function () {
  "use strict";

  var platformTabs = document.getElementById("nonGoldPlatformTabs");
  var chartsBody = document.getElementById("nonGoldChartsBody");
  if (!platformTabs || !chartsBody) return;

  var COLORS = {
    "QQ音乐": "#0ea5e9", "网易云音乐": "#ef4444", "酷狗音乐": "#2563eb",
    "汽水音乐": "#10b981", "抖音音乐": "#111827"
  };
  var LABEL = { total: "总榜", rising: "飙升榜" };
  var CHARTS = null;

  function esc(s) {
    if (window.Utils && window.Utils.escapeHtml) return window.Utils.escapeHtml(s);
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function rowHtml(s, platform) {
    var play = s.preview_url
      ? '<button class="song-play-btn" type="button" data-ng-play="1" ' +
          'data-title="' + esc(s.title) + '" data-artist="' + esc(s.artist || "") + '" ' +
          'data-audio="' + esc(s.preview_url) + '" data-url="' + esc(s.play_url || "") + '" ' +
          'data-platform="' + esc(platform) + '">试听</button>'
      : "";
    return "<tr>" +
      '<td class="rank-cell">' + (s.rank || "·") + "</td>" +
      '<td><a class="song-link" href="' + esc(s.play_url || "#") + '" target="_blank" rel="noopener noreferrer">' +
        esc(s.title) + '<span class="ext">↗</span></a></td>' +
      '<td class="artist-cell">' + esc(s.artist || "未知歌手") + "</td>" +
      '<td style="text-align:right">' + play + "</td>" +
    "</tr>";
  }

  function blockHtml(row) {
    var songs = row.songs || [];
    var color = COLORS[row.platform] || "var(--primary)";
    var table = songs.length
      ? '<table class="data-table"><thead><tr><th style="width:42px">#</th><th>歌曲</th>' +
        '<th>歌手</th><th style="width:60px"></th></tr></thead><tbody>' +
        songs.map(function (s) { return rowHtml(s, row.platform); }).join("") +
        "</tbody></table>"
      : '<div class="topic-empty">该榜单本轮未返回数据</div>';
    return '<div class="subchart">' +
      '<div class="subchart-head">' +
        '<div class="subchart-title"><span class="subchart-dot" style="background:' + color + '"></span>' +
          esc(LABEL[row.chart_type] || row.chart_type || "榜单") + "</div>" +
        '<span class="subchart-meta">' + (row.updated_at || row.stat_date || "") + "</span>" +
      "</div>" + table + "</div>";
  }

  function render(platform) {
    var rows = ((CHARTS && CHARTS.rows) || []).filter(function (r) { return r.platform === platform; });
    rows.sort(function (a, b) {
      var o = { total: 0, rising: 1 };
      return (o[a.chart_type] || 9) - (o[b.chart_type] || 9);
    });
    var color = COLORS[platform] || "var(--primary)";
    chartsBody.innerHTML = rows.length
      ? '<div class="platform-charts-title"><span class="platform-charts-dot" style="background:' +
        color + '"></span>' + esc(platform) + "</div>" +
        '<div class="subchart-grid">' + rows.map(blockHtml).join("") + "</div>"
      : '<div class="topic-empty">该平台暂无榜单数据</div>';
    Array.prototype.forEach.call(platformTabs.querySelectorAll("[data-ng-platform]"), function (b) {
      b.classList.toggle("tab-active", b.getAttribute("data-ng-platform") === platform);
    });
  }

  platformTabs.addEventListener("click", function (e) {
    var t = e.target;
    while (t && t !== platformTabs && !(t.getAttribute && t.getAttribute("data-ng-platform"))) t = t.parentNode;
    if (t && t !== platformTabs) render(t.getAttribute("data-ng-platform"));
  });

  // 试听：交给页面已有的 openPreview（non-gold-insight.js 里已定义）
  chartsBody.addEventListener("click", function (e) {
    var t = e.target;
    while (t && t !== chartsBody && !(t.getAttribute && t.getAttribute("data-ng-play"))) t = t.parentNode;
    if (!t || t === chartsBody) return;
    e.preventDefault();
    openSongPreview(t);
  });

  /**
   * 带超时与重试的 JSON 拉取。
   *
   * 站点在 GitHub Pages 上，冷缓存时 TTFB 实测能从 0.4s 抖到 9s+（边缘未预热），
   * 单次 fetch 没超时会让「正在加载榜单…」卡十几秒。给 6s 超时、最多 3 次：
   * 首次超时后边缘通常已热，重试基本立刻返回。
   */
  function fetchJSON(url, tries, timeout) {
    tries = tries || 3;
    timeout = timeout || 6000;

    function once(n) {
      return new Promise(function (resolve, reject) {
        var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeout);
        var sep = url.indexOf("?") < 0 ? "?" : "&";

        fetch(url + sep + "_t=" + Date.now() + "&_r=" + n, {
          cache: "no-store",
          credentials: "same-origin",
          signal: ctrl ? ctrl.signal : undefined,
        })
          .then(function (r) {
            clearTimeout(timer);
            if (!r.ok) throw new Error("HTTP " + r.status);
            return r.json();
          })
          .then(resolve)
          .catch(function (err) {
            clearTimeout(timer);
            reject(err);
          });
      }).catch(function (err) {
        if (n + 1 >= tries) throw err;
        if (n === 0) {
          chartsBody.innerHTML = '<div class="topic-empty">线路有点慢，正在重试…</div>';
        }
        return new Promise(function (r) { setTimeout(r, 400); }).then(function () { return once(n + 1); });
      });
    }

    return once(0);
  }

  fetchJSON("data/charts.json")
    .then(function (d) {
      CHARTS = d;
      var rows = (d && d.rows) || [];
      if (!rows.length) {
        chartsBody.innerHTML = '<div class="topic-empty">暂无平台榜单数据</div>';
        return;
      }
      var order = ["QQ音乐", "网易云音乐", "酷狗音乐", "汽水音乐", "抖音音乐"];
      var ps = [];
      rows.forEach(function (r) { if (r.platform && ps.indexOf(r.platform) === -1) ps.push(r.platform); });
      ps.sort(function (a, b) {
        var ia = order.indexOf(a), ib = order.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      platformTabs.innerHTML = ps.map(function (p, i) {
        return '<button class="tab' + (i === 0 ? " tab-active" : "") +
          '" type="button" data-ng-platform="' + esc(p) + '" role="tab">' + esc(p) + "</button>";
      }).join("");
      render(ps[0]);
    })
    .catch(function () {
      chartsBody.innerHTML = '<div class="topic-empty">榜单读取失败，请确认 data/charts.json 存在。</div>';
    });
})();
