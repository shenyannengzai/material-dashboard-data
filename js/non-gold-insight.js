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

  /**
   * 全量日耗 · 单曲/会员方向按 CID 聚合的数据（Snapshot.loadFullDaily 异步注入）。
   * 与金币洞察同源：都来自全量底表，而不是 daily.json 里的 TOP20 明细。
   */
  var fullDailyDates = null;      // { date: { items:[{dir,cid,name,amount,count}] } }
  var fullDailyTried = false;
  // 全量明细是否已经有结论（成功或失败）。
  // 没有它就只有「加载中」和「有数据」两种状态，中间态会误用 TOP20 明细渲染，
  // 算出「命中 6 天但只有 20 条素材」这种自相矛盾的结果。
  var fullDailySettled = false;

  /**
   * 可用日期（截至 t-2，按日期降序）。
   *
   * 2026-12-11 用户口径：非金币洞察要和金币洞察用同一套更新逻辑 ——
   * 两个功能读的其实是同一份日耗底表，命中天数不该出现 5 天 vs 6 天的差异。
   *
   * 金币洞察的「有数据」判定 = daily.json 里该日期有 rows（见 gold-insight.js
   * 的 windowDates()）。这里也改成**以 Store 的日期为准**，full-daily 只决定
   * 这个日期里取哪些单曲 CID。两边共用同一个日期源，天数天然一致；
   * 即使某天 full-daily 因故少了一天，也不会再出现天数对不上的情况。
   */
  function availableDates() {
    var end = shiftDate(ymd(new Date()), -2);
    var all = window.Store && typeof window.Store.getDates === "function"
      ? window.Store.getDates()
      : (fullDailyDates ? Object.keys(fullDailyDates) : []);
    return all.filter(function (d) { return d && d <= end; })
      .sort(function (a, b) { return b.localeCompare(a); });
  }

  /**
   * 把给定日期里的单曲素材按 CID 合并进 agg，返回命中的素材行数。
   * 优先用全量日耗数据（full-daily.json）；没加载时回落到 daily.json 的 TOP20。
   */
  function aggregateSingle(dates, agg) {
    var hits = 0;
    (dates || []).forEach(function (date) {
      if (fullDailyDates && fullDailyDates[date]) {
        var items = fullDailyDates[date].items || [];
        items.forEach(function (it) {
          var dirRaw = it.dir || "";
          if (!isSingleDirection(dirRaw)) return;
          var cid = String(it.cid || "").trim();
          if (!cid) return;
          var spend = Number(it.amount) || 0;
          if (!agg[cid]) {
            agg[cid] = {
              cid: cid,
              name: it.name || "",
              direction: cleanDir(dirRaw),
              spend: 0,
              count: 0
            };
          }
          agg[cid].spend += spend;
          agg[cid].count += Number(it.count) || 1;
          hits += 1;
        });
        return;
      }
      // 回落：daily.json 的 TOP20 明细（旧口径，仅当全量数据不可用时）
      var rec = window.Store && window.Store.getData ? window.Store.getData(date) : null;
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

    // 固定窗口 t-2 ~ t-8（与金币洞察一致）；无数据的日期自动跳过。
    // 全量日耗下每天有上千单曲 CID，不需要向前扩展窗口凑 TOP10。
    var usedDates = allDates.filter(function (d) { return d >= start && d <= end; });
    var agg = {};
    aggregateSingle(usedDates, agg);
    usedDates.sort(function (a, b) { return b.localeCompare(a); });
    var windowStart = usedDates.length ? usedDates[usedDates.length - 1] : start;
    var windowEnd = usedDates.length ? usedDates[0] : end;

    if (singleTitle) singleTitle.textContent = "近7天单曲 TOP10";
    if (singleRuleExample) {
      singleRuleExample.textContent = "统计窗口 " + start + " ~ " + end +
        "（t=" + today + "）；本次命中 " + usedDates.length + " 天有数据，无数据的日期自动跳过；" +
        "取自全量日耗底表（非 TOP20），单曲/会员方向按 CID 合并消耗。";
    }
    if (singleSubtitle) {
      singleSubtitle.textContent = "单曲方向 · 同一 CID 跨天消耗累加 · 降序排名" +
        (lastUpdated && lastUpdated.textContent && lastUpdated.textContent !== "—"
          ? " · " + lastUpdated.textContent : "");
    }

    if (!usedDates.length) {
      singleBody.innerHTML = '<div class="empty-state"><strong>暂无统计数据</strong>' +
        '统计窗口 ' + start + " ~ " + end + ' 内暂无日耗底表数据。</div>';
      return;
    }

    // 全量明细还没回来时先给骨架。
    //
    // 原判断是「!fullDailyDates && !snapshotReady() && usedDates.length < 3」，
    // 只会挡住「命中 1 天」这种极端情况；现在日期源换成 Store（与金币洞察一致），
    // 天数一开始就是对的，但明细还没到时会回落到 TOP20 —— 命中 6 天却只有
    // 20 条素材，看起来自相矛盾。所以改成「明细未定论就出骨架」。
    if (!fullDailySettled && !fullDailyDates) {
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
  /** 加载全量日耗（单曲/会员方向），加载完成后重渲染 TOP10 */
  function loadFullDaily() {
    if (fullDailyTried) return Promise.resolve();
    fullDailyTried = true;
    if (!window.Snapshot || typeof window.Snapshot.loadFullDaily !== "function") {
      fullDailySettled = true;   // 没有快照能力：直接放开，走 TOP20 回落
      return Promise.resolve();
    }
    return window.Snapshot.loadFullDaily().then(function (dates) {
      if (dates && Object.keys(dates).length) {
        fullDailyDates = dates;
      }
      fullDailySettled = true;
      renderSingle();
    }).catch(function () {
      // 加载失败：放开骨架，回落到 TOP20 明细（比一直空着好）
      fullDailySettled = true;
      renderSingle();
    });
  }

  if (window.RuleEngine) window.RuleEngine.onChange(renderSingle);
  renderPlatformTabs();
  renderSingle();
  loadFullDaily();
  var ready = window.Cloud
    ? window.Cloud.bootstrap(onCloudChange)
    : Promise.resolve({});
  ready.then(function (result) {
    renderSingle();
    loadFullDaily(); // 全量日耗（单曲 TOP10 数据源）
    loadCharts(); // SDK 就绪后再读榜单表
    if (result && result.error) showToast("云端连接失败：" + result.error + "，当前显示本机数据。", true);
  }).catch(function () {
    loadCharts();
  });
  startPolling();
})();
