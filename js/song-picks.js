/**
 * 创意洞察 · 选歌灵感
 *
 * 三段结构（顶部页签切换）：
 *   ① 今日首选    —— 5 首歌，卡片形式，可直接试听
 *   ② 当日创意构思 —— 5 个方向，每条带依据 / 怎么做 / 关联歌名
 *   ③ 热点追踪    —— 今日热点 + 近一周热点合并，用次级页签切换
 *
 * 数据来源：data/hot-topics.json（scripts/fetch_douyin_hot_topics.py 每日 9:00 生成）
 *   playbook.top_pick   —— 5 首首选，含 preview_url（汽水可播直链）
 *   playbook.directions —— 5 个创意方向
 *   playbook.summary    —— 一句话结论
 *   today / week        —— 今日与近一周热点
 *
 * 为什么不读云端表：短时效数据，同源静态文件最快，也无需维护云端表。
 * 加时间戳绕缓存。
 */
(function () {
  "use strict";

  var leadLine = document.getElementById("leadLine");
  var pickCards = document.getElementById("pickCards");
  var ideaBody = document.getElementById("ideaBody");
  var topicBody = document.getElementById("topicBody");
  var ruleExample = document.getElementById("pickRuleExample");
  var lastUpdated = document.getElementById("lastUpdated");
  var toastEl = document.getElementById("toast");
  var toastTimer = null;

  var navCountPicks = document.getElementById("navCountPicks");
  var navCountIdeas = document.getElementById("navCountIdeas");
  var navCountTopics = document.getElementById("navCountTopics");
  var navCountCharts = document.getElementById("navCountCharts");

  var DATA = null;
  var topicRange = "today";

  /* ---------------- 试听 ---------------- */
  var previewEl = document.getElementById("songPreview");
  var previewClose = document.getElementById("songPreviewClose");
  var previewTitle = document.getElementById("songPreviewTitle");
  var previewArtist = document.getElementById("songPreviewArtist");
  var previewPlayer = document.getElementById("songPreviewPlayer");
  var previewTip = document.getElementById("songPreviewTip");
  var previewLink = document.getElementById("songPreviewLink");
  var previewToken = 0;
  var chartPreviewUrl = null;   // 榜单试听用的 blob 地址，切换/关闭时要回收

  function esc(s) {
    if (window.Utils && window.Utils.escapeHtml) return window.Utils.escapeHtml(s);
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function showToast(msg, isError) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = isError ? "toast error" : "toast";
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3600);
  }

  /** 大数字友好化：2310.0万 / 1.3亿 */
  function bigText(v) {
    var n = Number(v) || 0;
    if (!n) return "—";
    if (n >= 100000000) return (n / 100000000).toFixed(2) + "亿";
    if (n >= 10000) return (n / 10000).toFixed(1) + "万";
    return String(n);
  }

  function releaseAudio() {
    previewToken += 1;
    var old = previewPlayer && previewPlayer.querySelector("audio");
    if (old) { try { old.pause(); old.currentTime = 0; } catch (e) { /* noop */ } }
    if (chartPreviewUrl) {
      try { URL.revokeObjectURL(chartPreviewUrl); } catch (e) { /* noop */ }
      chartPreviewUrl = null;
    }
    if (previewPlayer) previewPlayer.innerHTML = "";
  }

  function closePreview() {
    if (!previewEl || previewEl.hidden) return;
    releaseAudio();
    previewEl.hidden = true;
    document.body.style.overflow = "";
  }

  function openPreview(btn) {
    if (!previewEl) return;
    var title = btn.getAttribute("data-title") || "";
    var artist = btn.getAttribute("data-artist") || "";
    var audioUrl = btn.getAttribute("data-audio") || "";
    var pageUrl = btn.getAttribute("data-url") || "";

    releaseAudio();
    var token = previewToken;
    if (previewTitle) previewTitle.textContent = title;
    if (previewArtist) previewArtist.textContent = artist || "汽水音乐";
    if (previewTip) previewTip.hidden = true;

    if (audioUrl && previewPlayer) {
      var audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "auto";
      audio.setAttribute("referrerpolicy", "no-referrer");
      audio.src = audioUrl;
      audio.addEventListener("error", function () {
        if (token !== previewToken || !previewTip) return;
        previewTip.textContent = "试听直链已过期（平台链接有时效），可点右下角去汽水音乐收听。";
        previewTip.hidden = false;
      });
      previewPlayer.appendChild(audio);
      // 用户点了「试听」就是明确要听，直接起播，省一次点击
      var p = audio.play();
      if (p && typeof p.catch === "function") p.catch(function () { /* 被拦就等用户点 */ });
    } else if (previewTip) {
      previewTip.textContent = "该歌曲暂无可播放的试听音频，可点右下角去汽水音乐收听。";
      previewTip.hidden = false;
    }

    if (previewLink) previewLink.href = pageUrl || "#";
    previewEl.hidden = false;
    document.body.style.overflow = "hidden";
    if (previewClose) previewClose.focus();
  }

  if (previewClose) previewClose.addEventListener("click", closePreview);
  if (previewEl) {
    previewEl.addEventListener("click", function (e) {
      if (e.target === previewEl) closePreview();
    });
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closePreview();
  });

  /* ==================== ① 今日首选 5 首 ==================== */

  var PLAY_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  var TIER_CLS = { "高分享": "share", "高收藏": "collect", "上升期": "rise", "新歌榜同榜": "both" };

  function tierTags(tags) {
    return (tags || []).map(function (t) {
      return '<span class="tier ' + (TIER_CLS[t] || "rise") + '">' + esc(t) + "</span>";
    }).join("");
  }

  function pickCard(p, i) {
    var score = Number(p.score) || 0;
    var width = Math.max(6, Math.min(100, score));
    // 优先用转存到同源 data/audio/ 的文件：
    // 抖音 CDN 只放行 Referer 为 qishui.com/douyin.com 的请求，本站发起的直接播会 403。
    // preview_url 只在没转存成功时兜底（此时浏览器多半也播不了，但留着不碍事）。
    var audioSrc = p.audio || "";
    var hasAudio = !!audioSrc;
    var shareRate = Number(p.share_rate) || 0;

    var playBtn = hasAudio
      ? '<button class="pick-play-btn" type="button" data-play="1" ' +
          'data-title="' + esc(p.title) + '" data-artist="' + esc(p.artist || "") + '" ' +
          'data-audio="' + esc(audioSrc) + '" data-url="' + esc(p.play_url || "") + '">' +
          PLAY_ICON + '试听</button>'
      : '<button class="pick-play-btn" type="button" disabled>暂无试听</button>';

    return '<div class="pick-card">' +
      '<span class="pick-card-rank' + (i < 3 ? " top" : "") + '">' + (i + 1) + "</span>" +
      '<div class="pick-card-body">' +
        '<div class="pick-card-title">' + esc(p.title) + "</div>" +
        '<div class="pick-card-artist">' + esc(p.artist || "未知歌手") + "</div>" +
        '<div class="pick-card-metrics">' +
          "<div><span>收藏</span><b>" + bigText(p.collected) + "</b></div>" +
          "<div><span>分享率</span><b>" + (shareRate * 100).toFixed(1) + "%</b></div>" +
        "</div>" +
        '<div class="pick-card-score-row">' +
          '<span class="pick-card-score">' + score.toFixed(1) + "</span>" +
          '<span class="pick-card-bar"><i style="width:' + width + '%"></i></span>' +
        "</div>" +
        '<div class="pick-card-tags">' + tierTags(p.tags) + "</div>" +
        '<div class="pick-card-actions">' + playBtn +
          '<a class="pick-open-btn" href="' + esc(p.play_url || "#") + '" target="_blank" ' +
            'rel="noopener noreferrer">汽水 ↗</a>' +
        "</div>" +
      "</div>" +
    "</div>";
  }

  function renderPicks(data) {
    var pb = (data && data.playbook) || {};
    var picks = pb.top_pick || [];

    if (leadLine) {
      leadLine.textContent = pb.summary || "今日暂无结论。";
    }
    if (navCountPicks) navCountPicks.textContent = picks.length || "0";

    if (!pickCards) return;
    if (!picks.length) {
      pickCards.innerHTML = '<div class="topic-empty"><strong>今日暂无首选歌曲</strong>' +
        "汽水榜单本轮未取到有效数据，下次抓取会自动重试。</div>";
      return;
    }
    pickCards.innerHTML = picks.map(pickCard).join("");
  }

  /* ==================== ② 当日创意构思 ==================== */

  function ideaItem(d, i) {
    var songs = (d.songs || []).map(function (s) {
      return '<span class="idea-song">' + esc(s) + "</span>";
    }).join("");

    return '<div class="idea-item">' +
      '<div class="idea-head">' +
        '<span class="idea-num">' + (i + 1) + "</span>" +
        '<span class="idea-title">' + esc(d.title) + "</span>" +
      "</div>" +
      '<div class="idea-row"><span class="idea-label why">依据</span>' + esc(d.why) + "</div>" +
      '<div class="idea-row"><span class="idea-label how">怎么做</span>' + esc(d.how) + "</div>" +
      (songs ? '<div class="idea-songs">' + songs + "</div>" : "") +
    "</div>";
  }

  function renderIdeas(data) {
    var dirs = ((data && data.playbook) || {}).directions || [];
    if (navCountIdeas) navCountIdeas.textContent = dirs.length || "0";

    if (!ideaBody) return;
    if (!dirs.length) {
      ideaBody.innerHTML = '<div class="topic-empty"><strong>今日暂无创意构思</strong>' +
        "热点或榜单数据未就绪，请确认每日 9:00 的抓取任务已运行。</div>";
      return;
    }
    ideaBody.innerHTML = dirs.map(ideaItem).join("");
  }

  /* ==================== ③ 热点追踪 ==================== */

  function coverHtml(t) {
    // 抖音封面是带 x-expires 的签名 URL，隔天就会失效。
    // onerror 换成 ♪ 占位，避免破图或塌成细线。
    return t.cover
      ? '<div class="topic-cover"><img src="' + esc(t.cover) + '" alt="" loading="lazy" ' +
        "referrerpolicy=\"no-referrer\" onerror=\"this.parentNode.innerHTML='\u266a'\"></div>"
      : '<div class="topic-cover" aria-hidden="true">♪</div>';
  }

  /**
   * 热点名字点开后去哪里。
   *
   * 折腾过三轮，结论都写在下面，别再走回头路：
   *
   * ① `/hot/<sentence_id>`（最初方案）—— 隔天必失效。
   *    2026-12-08 逐条实测：
   *      甲亢哥 ...（当天 12-08 抓的）/hot/2787348 → ✅ 跳到视频页
   *      李荣浩 ...（昨天 12-07 抓的）/hot/2785995 → ❌「你要观看的视频不存在」
   *      宝石老舅...（昨天 12-07 抓的）/hot/2786296 → ❌「你要观看的视频不存在」
   *    李荣浩那条前一天还是好的、第二天就死 —— 它是抖音热榜的当日条目号。
   *
   * ② `group_id` 拼 `/video/<group_id>` —— 完全不可用。
   *    接口里的 group_id 是**话题聚合 ID**，不是视频 ID：
   *    批量实测 9 条无一例外，全部弹回抖音首页。
   *
   * ③ 现在的方案 —— 抓取的当天就把视频 ID 解析出来存进数据。
   *    /hot/<id> 在当天是活的，落地页是 /video/<aweme_id>；
   *    那个 aweme_id 才是视频本身的永久地址，隔天、全新无 cookie 会话都能打开。
   *    所以抓取脚本当天解析一次、把 video_url 写进 JSON，前端直接用它。
   *
   * 兜底顺序：有 video_url → 直接开视频；没有（当天没解析成功）→ 退搜索页。
   * 绝不退回到 /hot/<id>，那等于给用户一个明天就会坏的链接。
   */
  var TOPIC_HOME = "https://www.douyin.com/hot";

  function searchUrlOf(t) {
    return t.search_url ||
      ("https://www.douyin.com/search/" + encodeURIComponent(t.word || ""));
  }

  /** 该话题的落地地址：优先永久视频页，其次搜索页。 */
  function topicHrefOf(t) {
    var v = t.video_url || "";
    if (/^https?:\/\/[^\/]*douyin\.com\/video\/\d+/.test(v)) return v;
    if (t.aweme_id) return "https://www.douyin.com/video/" + t.aweme_id;
    return searchUrlOf(t);
  }

  function topicCardHtml(t, head, meta) {
    var search = searchUrlOf(t);
    var href = topicHrefOf(t);
    var isVideo = /\/video\/\d+/.test(href);
    var tip = isVideo ? "在抖音打开这条热点视频" : "去抖音搜这个话题";
    var hits = (t.hits || []).slice(0, 3).map(function (h) {
      return '<span class="topic-tag">' + esc(h) + "</span>";
    }).join("");

    return '<div class="topic-card">' +
      head + coverHtml(t) +
      '<div class="topic-main">' +
        '<a class="topic-word' + (isVideo ? " has-video" : "") + '" href="' +
          esc(href) + '" target="_blank" rel="noopener noreferrer" title="' +
          esc(tip) + '">' + esc(t.word) +
          (isVideo ? '<span class="video-mark" aria-hidden="true">▶</span>' : "") +
        "</a>" +
        '<div class="topic-meta">' + meta + "</div>" +
        '<div class="topic-tags">' + hits + "</div>" +
        '<div class="topic-links">' +
          '<a class="topic-link" href="' + esc(search) + '" target="_blank" ' +
            'rel="noopener noreferrer">去抖音搜这个话题 ↗</a>' +
        "</div>" +
      "</div>" +
    "</div>";
  }

  function todayCard(t) {
    var rankCls = Number(t.rank) <= 10 ? " hot" : "";
    var vcount = t.video_count ? "<span><b>" + t.video_count + "</b> 视频</span>" : "";
    var head = '<span class="topic-rank' + rankCls + '">' + (t.rank || "·") + "</span>";
    var meta = "<span>热度 <b>" + bigText(t.hot_value) + "</b></span>" + vcount;
    return topicCardHtml(t, head, meta);
  }

  function weekCard(t) {
    var days = Number(t.days) || 1;
    var badge = days > 1
      ? '<span class="day-badge">连挂 ' + days + " 天</span>"
      : '<span class="day-badge" style="background:#f1f5f9;color:var(--text-soft)">仅 1 天</span>';
    var meta = badge + "<span>最高 <b>#" + (t.best_rank || "·") + "</b></span>";
    return topicCardHtml(t, "", meta);
  }

  function secHead(text, count, dotColor) {
    return '<div class="sec-title"><span class="dot"' +
      (dotColor ? ' style="background:' + dotColor + '"' : "") + "></span>" + esc(text) +
      (count != null ? '<span class="count">' + count + "</span>" : "") + "</div>";
  }

  function renderTopics(data) {
    if (!topicBody) return;
    var list = ((data && data[topicRange]) || []);
    if (navCountTopics) navCountTopics.textContent = list.length || "0";

    if (!list.length) {
      if (topicRange === "today") {
        topicBody.innerHTML = '<div class="topic-empty"><strong>今日暂无音乐相关热点</strong>' +
          "抖音综合热榜当前 " + ((data && data.total_scanned) || 50) + " 条里没有命中音乐词库的话题。<br>" +
          "热点本身波动大，隔天通常就会有。</div>";
      } else {
        topicBody.innerHTML = '<div class="topic-empty"><strong>近一周还没有累积数据</strong>' +
          "近一周视图靠每日抓取逐天累积，明天开始就会滚起来。</div>";
      }
      return;
    }

    if (topicRange === "today") {
      topicBody.innerHTML = secHead("今日命中", list.length + " 条") +
        '<div class="topic-grid">' + list.map(todayCard).join("") + "</div>";
      return;
    }

    // 近一周：连挂多天的排前面，单独分组
    var multi = list.filter(function (t) { return (Number(t.days) || 1) > 1; });
    var single = list.filter(function (t) { return (Number(t.days) || 1) <= 1; });
    var html = "";

    // 累积天数不足 7 天时先说明一句。
    // 否则「连挂 2 天」会被当成完整一周的结论 —— 实际上只是两天数据里都在，
    // 参考价值完全不同。宁可把口径摊开讲，也别让人误读。
    var wd = Number(data && data.week_days) || 7;
    if (wd < 7) {
      html += '<div class="week-note">' +
        "<strong>近一周视图已累积 " + wd + " 天数据</strong>" +
        "（满 7 天前样本偏少，连挂天数会随每日抓取自动变长）。" +
        "抖音不提供历史榜单查询接口，只能从上线那天起逐日累积。" +
        "</div>";
    }

    if (multi.length) {
      html += secHead("连续多天在榜 · 更值得押", multi.length + " 条") +
        '<div class="topic-grid">' + multi.map(weekCard).join("") + "</div>";
    }
    if (single.length) {
      html += '<div style="margin-top:' + (multi.length ? "22px" : "0") + '">' +
        secHead("单日上榜", single.length + " 条", "#94a3b8") +
        '<div class="topic-grid">' + single.map(weekCard).join("") + "</div></div>";
    }
    topicBody.innerHTML = html;
  }

  /* ==================== ④ 五平台榜单 ==================== */

  /**
   * 还原原「音乐榜单」页的完整功能：
   *   5 平台次级页签 · 近七天日期筛选 · 每平台「总榜 / 飙升榜」并排 · 站内试听
   *
   * 数据读同源 data/charts.json（约 36KB），不读 920KB 的 snap.js。
   * 懒加载：只有切到该页签才拉，避免拖慢首屏。
   *
   * 试听说明：汽水/抖音榜的 preview_url 是 douyinvod 直链，有 Referer 防盗链，
   * 不能直接 <audio src>；这里先无来源 fetch 成 blob 再播（与别的页面同一套办法）。
   * QQ/网易云/酷狗的直链多为平台外链（music.163.com 等），常常 404，
   * 失败时给出提示并把「前往平台」链接兜住，不静默。
   */
  var CHART_PLATFORMS = [
    { key: "汽水音乐", color: "#2563eb" },
    { key: "QQ音乐", color: "#0d9488" },
    { key: "网易云音乐", color: "#db2777" },
    { key: "酷狗音乐", color: "#d97706" },
    { key: "抖音音乐", color: "#dc2626" }
  ];
  var CHART_LABEL = { total: "总榜", rising: "飙升榜" };

  var chartTabsEl = document.getElementById("platformTabs");
  var chartBodyEl = document.getElementById("chartBody");
  var chartDateInput = document.getElementById("chartDateSelect");
  var chartDateHint = document.getElementById("chartDateHint");
  var chartLoading = false;
  var chartLoaded = false;
  var chartState = { rows: [], date: null, platform: CHART_PLATFORMS[0].key };

  function chartEsc(s) {
    if (window.Utils && window.Utils.escapeHtml) return window.Utils.escapeHtml(s);
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /** 近七天可查日期（按日期降序） */
  function chartDates(rows) {
    var set = {};
    (rows || []).forEach(function (r) { if (r.stat_date) set[r.stat_date] = 1; });
    return Object.keys(set).sort(function (a, b) { return b.localeCompare(a); }).slice(0, 7);
  }

  function platformColor(key) {
    for (var i = 0; i < CHART_PLATFORMS.length; i++) {
      if (CHART_PLATFORMS[i].key === key) return CHART_PLATFORMS[i].color;
    }
    return "var(--primary)";
  }

  /** 某平台在某天的各榜原始记录有哪些平台出现过（顺序固定） */
  function platformsOf(rows) {
    var seen = {}, out = [];
    (rows || []).forEach(function (r) {
      if (r.platform && !seen[r.platform]) { seen[r.platform] = 1; out.push(r.platform); }
    });
    return CHART_PLATFORMS.map(function (p) { return p.key; })
      .filter(function (k) { return seen[k]; })
      .concat(out.filter(function (k) {
        return !CHART_PLATFORMS.some(function (p) { return p.key === k; });
      }));
  }

  function renderChartTabs() {
    if (!chartTabsEl) return;
    var ps = platformsOf(chartState.rows);
    chartTabsEl.innerHTML = ps.map(function (k) {
      var on = k === chartState.platform;
      return '<button class="tab' + (on ? " tab-active" : "") + '" type="button" role="tab" ' +
        'aria-selected="' + (on ? "true" : "false") + '" data-platform-tab="' + chartEsc(k) + '">' +
        chartEsc(k) + "</button>";
    }).join("");
  }

  /** 单个榜单表格 */
  function buildChartBlock(rec, platform, chartType, date) {
    var label = CHART_LABEL[chartType] || chartType;
    var songs = rec && Array.isArray(rec.songs) ? rec.songs : [];
    var head = '<div class="subchart-head">' +
      '<div class="subchart-title"><span class="subchart-dot" style="background:' +
        chartEsc(platformColor(platform)) + '"></span>' + chartEsc(label) + "</div>" +
      '<span class="subchart-meta">共 ' + songs.length + " 首</span></div>";

    if (!songs.length) {
      return '<div class="subchart">' + head +
        '<div class="topic-empty" style="padding:26px 14px">该榜单本轮未抓到数据</div></div>';
    }

    var body = songs.map(function (s, i) {
      var rank = Number(s.rank) || (i + 1);
      var hasAudio = !!s.preview_url;
      return "<tr>" +
        '<td class="rank-cell"><span class="rank' + (rank <= 3 ? " rank-" + rank : "") + '">' +
          rank + "</span></td>" +
        "<td><button type=\"button\" class=\"song-name-btn\" title=\"点击试听\" " +
          'data-chart-play="1" ' +
          'data-title="' + chartEsc(s.title) + '" ' +
          'data-artist="' + chartEsc(s.artist || "") + '" ' +
          'data-platform="' + chartEsc(platform) + '" ' +
          'data-audio="' + chartEsc(s.preview_url || "") + '" ' +
          'data-url="' + chartEsc(s.play_url || "") + '"' +
          (hasAudio ? "" : ' data-no-audio="1"') + ">" +
          chartEsc(s.title) + "</button></td>" +
        "<td>" + chartEsc(s.artist || "—") + "</td>" +
      "</tr>";
    }).join("");

    return '<div class="subchart">' + head +
      '<div class="table-wrap"><table class="data-table">' +
        '<thead><tr><th class="rank-cell">#</th><th>歌曲</th><th>歌手</th></tr></thead>' +
        "<tbody>" + body + "</tbody>" +
      "</table></div></div>";
  }

  function renderChartTable() {
    if (!chartBodyEl) return;
    var rows = chartState.rows || [];
    var dates = chartDates(rows);
    var date = chartState.date && dates.indexOf(chartState.date) !== -1
      ? chartState.date : dates[0];
    chartState.date = date || null;

    if (!rows.length || !date) {
      chartBodyEl.innerHTML = '<div class="topic-empty"><strong>暂无榜单数据</strong>' +
        "请确认每日 9:00 的抓取任务已运行。</div>";
      if (chartDateHint) chartDateHint.textContent = "近七天可查";
      return;
    }

    var platform = chartState.platform;
    var totalRec = null, risingRec = null;
    rows.forEach(function (r) {
      if (r.stat_date !== date || r.platform !== platform) return;
      if (r.chart_type === "total") totalRec = r;
      else if (r.chart_type === "rising") risingRec = r;
    });

    chartBodyEl.innerHTML =
      '<div class="chart-meta-line">榜单日期 ' + chartEsc(date) + " · " +
        chartEsc(platform) + " 总榜 / 飙升榜各取前十</div>" +
      '<div class="subchart-grid">' +
        buildChartBlock(totalRec, platform, "total", date) +
        buildChartBlock(risingRec, platform, "rising", date) +
      "</div>";

    if (chartDateInput) {
      chartDateInput.min = dates[dates.length - 1] || "";
      chartDateInput.max = dates[0] || "";
      chartDateInput.value = date;
    }
    if (chartDateHint) {
      chartDateHint.textContent = "近七天可查：" + dates.join("、");
    }
  }

  function ensureCharts() {
    if (chartLoaded || chartLoading) return;
    chartLoading = true;
    if (chartBodyEl) {
      chartBodyEl.innerHTML = '<div class="topic-empty">正在加载榜单…</div>';
    }
    fetchJSON("data/charts.json")
      .then(function (d) {
        chartState.rows = (d && d.rows) || [];
        chartLoaded = true;
        chartLoading = false;
        var ps = platformsOf(chartState.rows);
        if (ps.indexOf(chartState.platform) === -1 && ps.length) chartState.platform = ps[0];
        if (navCountCharts) navCountCharts.textContent = ps.length || "0";
        renderChartTabs();
        renderChartTable();
      })
      .catch(function () {
        chartLoading = false;
        if (chartBodyEl) {
          chartBodyEl.innerHTML = '<div class="topic-empty"><strong>榜单读取失败</strong>' +
            "请确认 data/charts.json 存在，或稍后重试。</div>";
        }
      });
  }

  if (chartTabsEl) {
    chartTabsEl.addEventListener("click", function (e) {
      var t = e.target;
      while (t && t !== chartTabsEl && !(t.getAttribute && t.getAttribute("data-platform-tab"))) {
        t = t.parentNode;
      }
      if (!t || t === chartTabsEl) return;
      var key = t.getAttribute("data-platform-tab");
      if (!key || key === chartState.platform) return;
      chartState.platform = key;
      renderChartTabs();
      renderChartTable();
    });
  }

  if (chartDateInput) {
    chartDateInput.addEventListener("change", function () {
      chartState.date = this.value || null;
      renderChartTable();
    });
  }

  if (chartBodyEl) {
    chartBodyEl.addEventListener("click", function (e) {
      var t = e.target;
      while (t && t !== chartBodyEl && !(t.getAttribute && t.getAttribute("data-chart-play"))) {
        t = t.parentNode;
      }
      if (!t || t === chartBodyEl) return;
      e.preventDefault();
      openChartPreview(t);
    });
  }

  /** 榜单内试听：汽水/抖音直链先转 blob 绕防盗链，其他平台直连并在失败时兜底提示 */
  function openChartPreview(btn) {
    if (!previewEl) return;
    var title = btn.getAttribute("data-title") || "";
    var artist = btn.getAttribute("data-artist") || "";
    var platform = btn.getAttribute("data-platform") || "";
    var audioUrl = btn.getAttribute("data-audio") || "";
    var playUrl = btn.getAttribute("data-url") || "";

    releaseAudio();
    var token = previewToken;
    if (previewTitle) previewTitle.textContent = title;
    if (previewArtist) previewArtist.textContent = (artist ? artist + " · " : "") + platform;
    if (previewTip) previewTip.hidden = true;

    function fail(msg) {
      if (token !== previewToken || !previewTip) return;
      previewTip.textContent = msg;
      previewTip.hidden = false;
    }

    function attach(src) {
      var audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "auto";
      audio.setAttribute("referrerpolicy", "no-referrer");
      audio.src = src;
      audio.addEventListener("error", function () {
        fail("该歌曲不支持站内试听，可点下方按钮前往" + (platform || "平台") + "收听。");
      });
      if (previewPlayer) previewPlayer.appendChild(audio);
      var p = audio.play();
      if (p && typeof p.catch === "function") p.catch(function () { /* 被拦就等用户点 */ });
    }

    if (!audioUrl) {
      fail("该歌曲暂无可播放源，可点下方按钮前往" + (platform || "平台") + "收听。");
    } else if (/douyinvod\.com|douyinstatic\.com/.test(audioUrl) && typeof fetch === "function") {
      // 抖音系 CDN 有 Referer 防盗链：无来源抓取后转 blob
      if (previewTip) { previewTip.textContent = "正在加载试听…"; previewTip.hidden = false; }
      fetch(audioUrl, { referrerPolicy: "no-referrer" })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.blob();
        })
        .then(function (blob) {
          if (token !== previewToken) return;
          chartPreviewUrl = URL.createObjectURL(blob);
          if (previewTip) previewTip.hidden = true;
          attach(chartPreviewUrl);
        })
        .catch(function () {
          fail("试听加载失败，可点下方按钮前往" + (platform || "平台") + "收听。");
        });
    } else {
      attach(audioUrl);
    }

    if (previewLink) {
      previewLink.href = playUrl || "#";
      previewLink.textContent = playUrl
        ? "前往" + (platform || "平台") + "收听 ↗"
        : "去平台搜索这首歌 ↗";
    }
    previewEl.hidden = false;
    document.body.style.overflow = "hidden";
    if (previewClose) previewClose.focus();
  }

  /* ==================== 页签切换 ==================== */

  function switchTopTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll("[data-picks-tab]"), function (b) {
      var on = b.getAttribute("data-picks-tab") === name;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-picks-panel]"), function (p) {
      p.hidden = p.getAttribute("data-picks-panel") !== name;
    });
    // 榜单体积 36KB，首次切到该页签才拉，不拖慢首屏
    if (name === "charts") ensureCharts();
  }

  function switchTopicRange(name) {
    topicRange = name;
    Array.prototype.forEach.call(document.querySelectorAll("[data-topic-range]"), function (b) {
      var on = b.getAttribute("data-topic-range") === name;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    renderTopics(DATA);
  }

  document.addEventListener("click", function (e) {
    var t = e.target;
    while (t && t !== document && !(t.getAttribute && (
      t.getAttribute("data-picks-tab") ||
      t.getAttribute("data-topic-range") ||
      t.getAttribute("data-play")
    ))) {
      t = t.parentNode;
    }
    if (!t || t === document) return;

    if (t.getAttribute("data-picks-tab")) {
      switchTopTab(t.getAttribute("data-picks-tab"));
      return;
    }
    if (t.getAttribute("data-topic-range")) {
      switchTopicRange(t.getAttribute("data-topic-range"));
      return;
    }
    if (t.getAttribute("data-play")) {
      e.preventDefault();
      openPreview(t);
    }
  });

  /* ==================== 载入 ==================== */

  /**
   * 带超时与重试的 JSON 拉取。
   *
   * 为什么需要：站点在 GitHub Pages 上，冷缓存时 TTFB 实测能从 0.4s 抖到 9s+
   * （CDN 边缘未预热）。单次 fetch 没有超时，用户会对着「正在加载」干等十几秒。
   * 这里给 6s 超时、最多 3 次；首次超时后 Pages 边缘通常已经热了，重试基本立刻返回。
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
        if (leadLine && n === 0) leadLine.textContent = "线路有点慢，正在重试…";
        return new Promise(function (r) { setTimeout(r, 400); }).then(function () { return once(n + 1); });
      });
    }

    return once(0);
  }

  function load() {
    fetchJSON("data/hot-topics.json")
      .then(function (data) {
        DATA = data;
        renderPicks(data);
        renderIdeas(data);
        renderTopics(data);
        if (lastUpdated) {
          lastUpdated.textContent = "数据时间：" + (data.generated_at || "—");
        }
        if (ruleExample) {
          // 近一周累积不足 7 天时，热点页顶部已有一条黄色口径说明，
          // 这里只报「口径 7 天」这个固定定义，不再重复累积天数，避免同一句话出现两遍。
          ruleExample.textContent = "本轮扫描抖音综合热榜 " + (data.total_scanned || 0) +
            " 条，命中音乐相关 " + ((data.today || []).length) + " 条；汽水音乐取 " +
            (data.songs_total || 0) + " 首打分排序。近一周口径 " +
            (data.week_days || 7) + " 天。每日 9:00 自动重抓。";
        }
      })
      .catch(function (err) {
        var tip = '<div class="topic-empty"><strong>数据读取失败</strong>' +
          "未找到 data/hot-topics.json，请确认每日 9:00 的抓取任务已运行，" +
          "或手动执行 <code>python3 scripts/fetch_douyin_hot_topics.py</code>。</div>";
        if (pickCards) pickCards.innerHTML = tip;
        if (ideaBody) ideaBody.innerHTML = tip;
        if (topicBody) topicBody.innerHTML = tip;
        if (leadLine) leadLine.textContent = "数据未就绪";
        if (lastUpdated) lastUpdated.textContent = "数据未就绪";
        showToast("数据尚未生成：" + ((err && err.message) || err), true);
      });
  }

  load();

  // 支持 #charts 直达榜单页签（分享链接时可以定位到具体视图）
  if ((location.hash || "").replace("#", "") === "charts") {
    switchTopTab("charts");
  }
})();
