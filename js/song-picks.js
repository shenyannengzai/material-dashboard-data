/**
 * 创意洞察 · 选歌灵感
 *
 * 页面三段：
 *   ① 今日选歌方向与创意构思（最上方，先给结论）
 *   ② 三个页签：选歌推荐榜 / 今日音乐热点 / 近一周热点
 *   ③ 选歌依据说明
 *
 * 数据来源：data/hot-topics.json（scripts/fetch_douyin_hot_topics.py 每日 9:00 生成）
 *   playbook.directions —— 5 个创意方向，why/how 里直接引用真实数据
 *   songs               —— 汽水音乐热歌榜/新歌榜打分后的选歌推荐
 *   today               —— 当日抖音音乐相关热点
 *   week                —— 近一周按话题聚合的热点
 *
 * 为什么不读云端表：这是每天刷新的短时效数据，同源静态文件最快，
 * 也不必为了它维护一张云端表。加时间戳绕缓存即可。
 */
(function () {
  "use strict";

  var playbookBody = document.getElementById("playbookBody");
  var pbSummary = document.getElementById("pbSummary");
  var songsBody = document.getElementById("songsBody");
  var songsMeta = document.getElementById("songsMeta");
  var todayBody = document.getElementById("todayBody");
  var weekBody = document.getElementById("weekBody");
  var ruleExample = document.getElementById("pickRuleExample");
  var lastUpdated = document.getElementById("lastUpdated");
  var toastEl = document.getElementById("toast");
  var toastTimer = null;

  var DATA = null;
  var activeFilter = "all";

  function esc(s) {
    return window.Utils && window.Utils.escapeHtml
      ? window.Utils.escapeHtml(s)
      : String(s == null ? "" : s)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
  }

  function showToast(msg, isError) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = isError ? "toast error" : "toast";
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.hidden = true;
    }, 3600);
  }

  /** 大数字友好化：2310.0万 / 1.3亿 */
  function bigText(v) {
    var n = Number(v) || 0;
    if (!n) return "—";
    if (n >= 100000000) return (n / 100000000).toFixed(2) + "亿";
    if (n >= 10000) return (n / 10000).toFixed(1) + "万";
    return String(n);
  }

  /* ===================== ① 今日选歌方向与创意构思 ===================== */

  var DIR_ICONS = ["①", "②", "③", "④", "⑤", "⑥"];

  function dirBlock(d, i) {
    var songs = (d.songs || []).map(function (s) {
      return '<span class="pb-song">' + esc(s) + "</span>";
    }).join("");

    return '<div class="pb-dir">' +
      '<div class="pb-dir-title">' +
        '<span class="pb-num">' + (i + 1) + "</span>" +
        "<span>" + esc(d.title) + "</span>" +
      "</div>" +
      '<div class="pb-row"><span class="pb-label why">依据</span>' + esc(d.why) + "</div>" +
      '<div class="pb-row"><span class="pb-label how">怎么做</span>' + esc(d.how) + "</div>" +
      (songs ? '<div class="pb-songs">' + songs + "</div>" : "") +
    "</div>";
  }

  function renderPlaybook(data) {
    var pb = (data && data.playbook) || {};
    var dirs = pb.directions || [];

    if (pbSummary) {
      var nTop = (pb.top_pick || []).length;
      pbSummary.textContent = (data.stat_date || data.generated_at || "—") +
        " · " + dirs.length + " 个方向 · " + nTop + " 首首选";
    }

    if (!playbookBody) return;

    if (!dirs.length) {
      playbookBody.innerHTML = '<div class="topic-empty"><strong>今日暂无选歌建议</strong>' +
        "热点或榜单数据未就绪，请确认每日 9:00 的抓取任务已运行。</div>";
      return;
    }

    var summary = pb.summary
      ? '<p class="pb-lead">' + esc(pb.summary) + "</p>"
      : "";

    // 首选 MV：把 top_pick 做成一行可直接抄的结论
    var topPick = (pb.top_pick || []).map(function (s, i) {
      return '<a class="pb-top-item" href="' + esc(s.play_url || "#") + '" target="_blank" rel="noopener noreferrer" ' +
          'title="到汽水音乐收听">' +
        '<span class="pb-top-rank">' + (i + 1) + "</span>" +
        '<span class="pb-top-main">' +
          '<strong>' + esc(s.title) + "</strong>" +
          '<em>' + esc(s.artist || "未知歌手") + "</em>" +
        "</span>" +
        '<span class="pb-top-score">' + (s.score != null ? s.score : "—") + "</span>" +
      "</a>";
    }).join("");

    var topPickHtml = topPick
      ? '<div class="pb-top"><div class="pb-top-head">今日首选（分数越高越值得优先做）</div>' +
        '<div class="pb-top-list">' + topPick + "</div></div>"
      : "";

    playbookBody.innerHTML = summary + topPickHtml +
      '<div class="pb-dirs">' + dirs.map(dirBlock).join("") + "</div>";
  }

  /* ===================== ② 选歌推荐榜 ===================== */

  var FILTERS = [
    { key: "all", label: "全部" },
    { key: "高分享", label: "高分享 · 拉新" },
    { key: "高收藏", label: "高收藏 · 留存" },
    { key: "上升期", label: "上升期 · 追势" },
    { key: "新歌榜同榜", label: "双榜在榜" }
  ];

  function rankDelta(r) {
    if (r.rank_type === "new") return '<span class="delta-new">NEW</span>';
    if (r.rank_type === "up") return '<span class="delta-up">↑' + (r.rank_delta || 0) + "</span>";
    if (r.rank_type === "down") return '<span class="delta-down">↓' + (r.rank_delta || 0) + "</span>";
    return '<span class="delta-flat">—</span>';
  }

  function tierBadges(tags) {
    return (tags || []).map(function (t) {
      var cls = "rise";
      if (t === "高分享") cls = "share";
      else if (t === "高收藏") cls = "collect";
      else if (t === "新歌榜同榜") cls = "both";
      return '<span class="tier ' + cls + '">' + esc(t) + "</span>";
    }).join("");
  }

  function shareRateText(r) {
    var v = Number(r.share_rate) || 0;
    return (v * 100).toFixed(1) + "%";
  }

  function songRows(list) {
    return list.map(function (r, i) {
      var score = Number(r.score) || 0;
      var width = Math.max(6, Math.min(100, score));
      var genres = (r.genres || []).slice(0, 2).map(function (g) {
        return "<span>" + esc(g) + "</span>";
      }).join("");
      var rel = r.relation ? '<span class="song-rel" title="' + esc(r.relation) + '">' + esc(r.relation) + "</span>" : "";

      return "<tr>" +
        '<td class="rank-cell">' + (i + 1) + "</td>" +
        "<td>" +
          '<a class="song-link" href="' + esc(r.play_url || "#") + '" target="_blank" rel="noopener noreferrer" ' +
            'title="打开汽水音乐收听">' + esc(r.title) + '<span class="ext">↗</span></a>' +
          rel +
        "</td>" +
        '<td class="artist-cell">' + esc(r.artist || "未知歌手") + "</td>" +
        '<td class="metric">' + bigText(r.collected) + "</td>" +
        '<td class="metric">' + bigText(r.shared) + "</td>" +
        '<td class="metric">' + shareRateText(r) + "</td>" +
        '<td class="metric">' + rankDelta(r) + "</td>" +
        '<td class="metric"><span class="pick-score">' + score.toFixed(1) +
          '<span class="pick-bar"><i style="width:' + width + '%"></i></span></span></td>' +
        '<td><div class="genre-cell">' + genres + "</div>" + tierBadges(r.tags) + "</td>" +
      "</tr>";
    }).join("");
  }

  function renderSongs(data) {
    if (!songsBody) return;
    var all = (data && data.songs) || [];

    if (!all.length) {
      songsBody.innerHTML = '<div class="topic-empty"><strong>暂无选歌推荐</strong>' +
        "汽水音乐榜单本轮未取到数据，下次抓取会自动重试。</div>";
      return;
    }

    var list = activeFilter === "all"
      ? all
      : all.filter(function (r) {
          return (r.tags || []).indexOf(activeFilter) !== -1;
        });

    var chips = FILTERS.map(function (f) {
      var n = f.key === "all"
        ? all.length
        : all.filter(function (r) { return (r.tags || []).indexOf(f.key) !== -1; }).length;
      return '<button class="pick-filter-chip' + (f.key === activeFilter ? " on" : "") +
        '" type="button" data-pick-filter="' + f.key + '">' +
        f.label + (n ? '<span style="opacity:.6"> ' + n + "</span>" : "") + "</button>";
    }).join("");

    var table = list.length
      ? '<table class="data-table pick-table"><thead><tr>' +
          "<th>#</th><th>歌曲</th><th>歌手</th>" +
          '<th title="汽水音乐收藏数">收藏</th>' +
          '<th title="汽水音乐分享数">分享</th>' +
          '<th title="分享数 / 收藏数，越高越有传播力">分享率</th>' +
          '<th title="相对上一期的排名变化">势能</th>' +
          '<th title="收藏 40% + 分享 35% + 势能 25%">得分</th>' +
          "<th>曲风 / 标签</th>" +
        "</tr></thead><tbody>" + songRows(list) + "</tbody></table>"
      : '<div class="topic-empty">该筛选项下暂无歌曲，换个条件看看。</div>';

    songsBody.innerHTML = '<div class="pick-filter">' + chips +
      '<span class="pick-hint">同分时优先高分享率</span></div>' + table;

    if (songsMeta) {
      songsMeta.textContent = "汽水音乐热歌榜 + 新歌榜 · 共取 " + (data.songs_total || all.length) +
        " 首，按拉新潜力打分排序（" + (data.stat_date || "—") + "）";
    }
  }

  /* ===================== ③ 热点卡片 ===================== */

  function coverHtml(t) {
    // 抖音封面是带 x-expires 的签名 URL，隔天失效。
    // onerror 时换成 ♪ 占位，避免破图或塌成细线。
    return t.cover
      ? '<div class="topic-cover"><img src="' + esc(t.cover) + '" alt="" loading="lazy" ' +
        "referrerpolicy=\"no-referrer\" onerror=\"this.parentNode.innerHTML='\u266a'\"></div>"
      : '<div class="topic-cover" aria-hidden="true">♪</div>';
  }

  function todayCard(t) {
    var hits = (t.hits || []).slice(0, 3).map(function (h) {
      return '<span class="topic-tag">' + esc(h) + "</span>";
    }).join("");
    var rankCls = Number(t.rank) <= 10 ? " hot" : "";
    var vcount = t.video_count ? "<span><b>" + t.video_count + "</b> 个视频</span>" : "";

    return '<a class="topic-card" href="' + esc(t.url) + '" target="_blank" rel="noopener noreferrer" ' +
        'title="点击打开抖音热点页">' +
      '<span class="topic-rank' + rankCls + '">' + (t.rank || "·") + "</span>" +
      coverHtml(t) +
      '<div class="topic-main">' +
        '<div class="topic-word">' + esc(t.word) + "</div>" +
        '<div class="topic-meta">' +
          "<span>热度 <b>" + bigText(t.hot_value) + "</b></span>" + vcount +
        "</div>" +
        '<div class="topic-tags">' + hits + "</div>" +
      "</div>" +
    "</a>";
  }

  function weekCard(t) {
    var hits = (t.hits || []).slice(0, 3).map(function (h) {
      return '<span class="topic-tag">' + esc(h) + "</span>";
    }).join("");
    var days = Number(t.days) || 1;
    var badge = days > 1
      ? '<span class="day-badge">连挂 ' + days + " 天</span>"
      : '<span class="day-badge" style="background:#f1f5f9;color:var(--text-soft)">仅 1 天</span>';

    return '<a class="topic-card" href="' + esc(t.url) + '" target="_blank" rel="noopener noreferrer" ' +
        'title="点击打开抖音热点页">' +
      coverHtml(t) +
      '<div class="topic-main">' +
        '<div class="topic-word">' + esc(t.word) + "</div>" +
        '<div class="topic-meta">' + badge +
          "<span>最高 <b>#" + (t.best_rank || "·") + "</b></span>" +
          "<span>峰值热度 <b>" + bigText(t.max_hot) + "</b></span>" +
        "</div>" +
        '<div class="topic-tags">' + hits + "</div>" +
      "</div>" +
    "</a>";
  }

  function sectionHead(dot, text, count) {
    return '<div class="sec-title"><span class="dot"' +
      (dot ? ' style="background:' + dot + '"' : "") + "></span>" + esc(text) +
      (count != null ? '<span class="count">' + count + "</span>" : "") + "</div>";
  }

  function renderToday(data) {
    if (!todayBody) return;
    var list = (data && data.today) || [];
    if (!list.length) {
      todayBody.innerHTML = '<div class="topic-empty"><strong>今日暂无音乐相关热点</strong>' +
        "抖音综合热榜当前 " + ((data && data.total_scanned) || 50) + " 条里没有命中音乐词库的话题。<br>" +
        "热点本身波动大，隔天通常就会有。</div>";
      return;
    }
    todayBody.innerHTML = sectionHead("", "今日命中", list.length + " 条") +
      '<div class="topic-grid">' + list.map(todayCard).join("") + "</div>";
  }

  function renderWeek(data) {
    if (!weekBody) return;
    var list = (data && data.week) || [];
    if (!list.length) {
      weekBody.innerHTML = '<div class="topic-empty"><strong>近一周还没有累积数据</strong>' +
        "近一周视图靠每日抓取逐天累积，今天刚上线，明天开始就会滚起来。</div>";
      return;
    }

    var multi = list.filter(function (t) { return (Number(t.days) || 1) > 1; });
    var single = list.filter(function (t) { return (Number(t.days) || 1) <= 1; });

    var html = "";
    if (multi.length) {
      html += sectionHead("", "连续多天在榜 · 更值得押", multi.length + " 条") +
        '<div class="topic-grid">' + multi.map(weekCard).join("") + "</div>";
    }
    if (single.length) {
      html += '<div style="margin-top:' + (multi.length ? "22px" : "0") + '">' +
        sectionHead("#94a3b8", "单日上榜", single.length + " 条") +
        '<div class="topic-grid">' + single.map(weekCard).join("") + "</div></div>";
    }
    weekBody.innerHTML = html;
  }

  /* ===================== ④ 五平台榜单 ===================== */

  var platformTabs = document.getElementById("platformTabs");
  var chartsBody = document.getElementById("chartsBody");

  var PLATFORM_COLORS = {
    "QQ音乐": "#0ea5e9",
    "网易云音乐": "#ef4444",
    "酷狗音乐": "#2563eb",
    "汽水音乐": "#10b981",
    "抖音音乐": "#111827"
  };
  var CHART_LABEL = { total: "总榜", rising: "飙升榜" };

  var CHARTS = null;
  var activePlatform = "";

  var previewEl = document.getElementById("songPreview");
  var previewClose = document.getElementById("songPreviewClose");
  var previewTitle = document.getElementById("songPreviewTitle");
  var previewArtist = document.getElementById("songPreviewArtist");
  var previewPlayer = document.getElementById("songPreviewPlayer");
  var previewTip = document.getElementById("songPreviewTip");
  var previewLink = document.getElementById("songPreviewLink");
  var previewToken = 0;

  function releaseAudio() {
    previewToken += 1;
    var old = previewPlayer && previewPlayer.querySelector("audio");
    if (old) { try { old.pause(); old.currentTime = 0; } catch (e) { /* noop */ } }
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
    var source = btn.getAttribute("data-source") || "";

    releaseAudio();
    var token = previewToken;
    if (previewTitle) previewTitle.textContent = title;
    if (previewArtist) previewArtist.textContent = artist ? artist + " · " + source : source;
    if (previewTip) previewTip.hidden = true;

    if (audioUrl && previewPlayer) {
      var audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "auto";
      audio.setAttribute("referrerpolicy", "no-referrer");
      audio.src = audioUrl;
      audio.addEventListener("error", function () {
        if (token !== previewToken || !previewTip) return;
        previewTip.textContent = "直链已过期（平台链接有时效），可点右侧按钮去原平台收听。";
        previewTip.hidden = false;
      });
      previewPlayer.appendChild(audio);
    } else if (previewTip) {
      previewTip.textContent = "该歌曲暂无可播放音频，请前往原平台收听。";
      previewTip.hidden = false;
    }

    if (previewLink) previewLink.href = pageUrl || "#";
    previewEl.hidden = false;
    document.body.style.overflow = "hidden";
    if (previewClose) previewClose.focus();
  }

  function chartSongRow(s, platform) {
    var preview = s.preview_url
      ? '<button class="song-play-btn" type="button" data-play="1" ' +
          'data-title="' + esc(s.title) + '" data-artist="' + esc(s.artist || "") + '" ' +
          'data-audio="' + esc(s.preview_url) + '" data-url="' + esc(s.play_url || "") + '" ' +
          'data-source="' + esc(platform) + '">试听</button>'
      : "";
    return "<tr>" +
      '<td class="rank-cell">' + (s.rank || "·") + "</td>" +
      "<td>" +
        '<a class="song-link" href="' + esc(s.play_url || "#") + '" target="_blank" rel="noopener noreferrer">' +
          esc(s.title) + '<span class="ext">↗</span></a>' +
      "</td>" +
      '<td class="artist-cell">' + esc(s.artist || "未知歌手") + "</td>" +
      '<td style="text-align:right">' + preview + "</td>" +
    "</tr>";
  }

  function chartBlock(row) {
    var songs = row.songs || [];
    var label = CHART_LABEL[row.chart_type] || row.chart_type || "榜单";
    var color = PLATFORM_COLORS[row.platform] || "var(--primary)";
    var table = songs.length
      ? '<table class="data-table"><thead><tr>' +
          '<th style="width:42px">#</th><th>歌曲</th><th>歌手</th><th style="width:60px"></th>' +
        "</tr></thead><tbody>" +
        songs.map(function (s) { return chartSongRow(s, row.platform); }).join("") +
        "</tbody></table>"
      : '<div class="topic-empty">该榜单本轮未返回数据</div>';

    return '<div class="subchart">' +
      '<div class="subchart-head">' +
        '<div class="subchart-title"><span class="subchart-dot" style="background:' + color + '"></span>' +
          esc(label) + "</div>" +
        '<span class="subchart-meta">' + (row.updated_at || row.stat_date || "") + "</span>" +
      "</div>" + table +
    "</div>";
  }

  function renderPlatform(platform) {
    if (!chartsBody) return;
    activePlatform = platform;
    var rows = ((CHARTS && CHARTS.rows) || []).filter(function (r) {
      return r.platform === platform;
    });

    // 总榜在前，飙升榜在后
    rows.sort(function (a, b) {
      var order = { total: 0, rising: 1 };
      return (order[a.chart_type] || 9) - (order[b.chart_type] || 9);
    });

    var color = PLATFORM_COLORS[platform] || "var(--primary)";
    chartsBody.innerHTML = rows.length
      ? '<div class="platform-charts-title"><span class="platform-charts-dot" style="background:' +
          color + '"></span>' + esc(platform) + "</div>" +
        '<div class="subchart-grid">' + rows.map(chartBlock).join("") + "</div>"
      : '<div class="topic-empty">该平台暂无榜单数据</div>';

    Array.prototype.forEach.call(platformTabs.querySelectorAll("[data-platform]"), function (b) {
      b.classList.toggle("tab-active", b.getAttribute("data-platform") === platform);
    });
  }

  function renderCharts(data) {
    if (!platformTabs) return;
    CHARTS = data;
    var rows = (data && data.rows) || [];
    if (!rows.length) {
      if (chartsBody) {
        chartsBody.innerHTML = '<div class="topic-empty"><strong>暂无平台榜单</strong>' +
          "data/charts.json 没有数据，下次抓取会自动重试。</div>";
      }
      return;
    }

    var order = ["QQ音乐", "网易云音乐", "酷狗音乐", "汽水音乐", "抖音音乐"];
    var platforms = [];
    rows.forEach(function (r) {
      if (r.platform && platforms.indexOf(r.platform) === -1) platforms.push(r.platform);
    });
    platforms.sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });

    platformTabs.innerHTML = platforms.map(function (p, i) {
      return '<button class="tab' + (i === 0 ? " tab-active" : "") +
        '" type="button" data-platform="' + esc(p) + '" role="tab">' + esc(p) + "</button>";
    }).join("");

    renderPlatform(platforms[0]);
  }

  function loadCharts() {
    if (!chartsBody) return;
    // charts.json 只有 36KB，保持轻量；先出表再补其他。
    fetch("data/charts.json?_t=" + Date.now(), { cache: "no-store", credentials: "same-origin" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d) renderCharts(d); })
      .catch(function () {
        if (chartsBody) {
          chartsBody.innerHTML = '<div class="topic-empty"><strong>榜单读取失败</strong>' +
            "未找到 data/charts.json。</div>";
        }
      });
  }

  /* ===================== 页签 + 筛选事件 ===================== */

  function switchTab(name) {
    var tabs = document.querySelectorAll("[data-picks-tab]");
    Array.prototype.forEach.call(tabs, function (b) {
      var on = b.getAttribute("data-picks-tab") === name;
      b.classList.toggle("tab-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    var panels = document.querySelectorAll("[data-picks-panel]");
    Array.prototype.forEach.call(panels, function (p) {
      p.hidden = p.getAttribute("data-picks-panel") !== name;
    });
  }

  document.addEventListener("click", function (event) {
    var t = event.target;
    while (t && t !== document && !(t.getAttribute && (
      t.getAttribute("data-picks-tab") ||
      t.getAttribute("data-pick-filter") ||
      t.getAttribute("data-platform") ||
      t.getAttribute("data-play")
    ))) {
      t = t.parentNode;
    }
    if (!t || t === document) return;

    if (t.getAttribute("data-picks-tab")) {
      switchTab(t.getAttribute("data-picks-tab"));
      return;
    }
    if (t.getAttribute("data-pick-filter")) {
      activeFilter = t.getAttribute("data-pick-filter");
      renderSongs(DATA);
      return;
    }
    if (t.getAttribute("data-platform")) {
      renderPlatform(t.getAttribute("data-platform"));
      return;
    }
    if (t.getAttribute("data-play")) {
      event.preventDefault();
      openPreview(t);
    }
  });

  if (previewClose) previewClose.addEventListener("click", closePreview);
  if (previewEl) {
    previewEl.addEventListener("click", function (event) {
      if (event.target === previewEl) closePreview();
    });
  }
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closePreview();
  });

  /* ===================== 载入 ===================== */

  function load() {
    var url = "data/hot-topics.json?_t=" + Date.now();
    fetch(url, { cache: "no-store", credentials: "same-origin" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (data) {
        DATA = data;
        renderPlaybook(data);
        renderSongs(data);
        renderToday(data);
        renderWeek(data);
        if (lastUpdated) {
          lastUpdated.textContent = "数据时间：" + (data.generated_at || "—");
        }
        if (ruleExample) {
          ruleExample.textContent = "本轮扫描抖音综合热榜 " + (data.total_scanned || 0) +
            " 条，命中音乐相关 " + ((data.today || []).length) + " 条；" +
            "汽水音乐取 " + (data.songs_total || 0) + " 首，打分后取前 " +
            ((data.songs || []).length) + " 首。近一周口径 " +
            (data.week_days || 7) + " 天。每日 9:00 自动重抓。";
        }
      })
      .catch(function (err) {
        var tip = '<div class="topic-empty"><strong>数据读取失败</strong>' +
          "未找到 data/hot-topics.json，请确认每日 9:00 的抓取任务已运行，" +
          "或手动执行 <code>python3 scripts/fetch_douyin_hot_topics.py</code>。</div>";
        if (playbookBody) playbookBody.innerHTML = tip;
        if (songsBody) songsBody.innerHTML = tip;
        if (todayBody) todayBody.innerHTML = tip;
        if (weekBody) weekBody.innerHTML = tip;
        if (lastUpdated) lastUpdated.textContent = "数据未就绪";
        showToast("数据尚未生成：" + ((err && err.message) || err), true);
      });
  }

  load();
  loadCharts();
})();
