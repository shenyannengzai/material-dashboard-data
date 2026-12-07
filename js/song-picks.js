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

  function todayCard(t) {
    var hits = (t.hits || []).slice(0, 3).map(function (h) {
      return '<span class="topic-tag">' + esc(h) + "</span>";
    }).join("");
    var rankCls = Number(t.rank) <= 10 ? " hot" : "";
    var vcount = t.video_count ? "<span><b>" + t.video_count + "</b> 视频</span>" : "";

    return '<a class="topic-card" href="' + esc(t.url) + '" target="_blank" rel="noopener noreferrer" ' +
        'title="点击打开抖音热点页">' +
      '<span class="topic-rank' + rankCls + '">' + (t.rank || "·") + "</span>" +
      coverHtml(t) +
      '<div class="topic-main">' +
        '<div class="topic-word">' + esc(t.word) + "</div>" +
        '<div class="topic-meta"><span>热度 <b>' + bigText(t.hot_value) + "</b></span>" + vcount + "</div>" +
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
        "</div>" +
        '<div class="topic-tags">' + hits + "</div>" +
      "</div>" +
    "</a>";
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
})();
