/**
 * 创意灵感 · 热点推送
 *
 * 数据来源：data/hot-topics.json（由 scripts/fetch_douyin_hot_topics.py 每日 9:00 生成）
 *   topics      —— 抖音综合热榜里筛出的音乐相关热点，带 sentence_id 可直达热点页
 *   music_chart —— 抖音热歌榜，带可播放音频直链
 *
 * 为什么不用云端表：热点是每天刷新的短时效数据，读同源静态文件最快，
 * 也不需要额外维护一张表；发布时随站点一起上线即可。
 */
(function () {
  "use strict";

  var topicBody = document.getElementById("topicBody");
  var dyMusicBody = document.getElementById("dyMusicBody");
  var ruleExample = document.getElementById("hotRuleExample");
  var lastUpdated = document.getElementById("lastUpdated");
  var toastEl = document.getElementById("toast");
  var toastTimer = null;

  var previewEl = document.getElementById("songPreview");
  var previewClose = document.getElementById("songPreviewClose");
  var previewTitle = document.getElementById("songPreviewTitle");
  var previewArtist = document.getElementById("songPreviewArtist");
  var previewPlayer = document.getElementById("songPreviewPlayer");
  var previewTip = document.getElementById("songPreviewTip");
  var previewLink = document.getElementById("songPreviewLink");
  var previewPlay = document.getElementById("songPreviewPlay");
  var previewToken = 0;
  var previewObjectUrl = null;

  function esc(s) {
    return window.Utils ? window.Utils.escapeHtml(s) : String(s == null ? "" : s);
  }

  function showToast(msg, isError) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = isError ? "toast error" : "toast";
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3600);
  }

  /** 热度数值友好化：1216.4万 */
  function hotText(v) {
    var n = Number(v) || 0;
    if (!n) return "—";
    if (n >= 100000000) return (n / 100000000).toFixed(1) + "亿";
    if (n >= 10000) return (n / 10000).toFixed(1) + "万";
    return String(n);
  }

  /* ---------------- 话题卡片 ---------------- */

  function topicCard(t) {
    var gradeLabel = t.grade === "music" ? "音乐热点" : "可能相关";
    var tags = (t.hits || []).slice(0, 4).map(function (h) {
      return '<span class="topic-tag">' + esc(h) + '</span>';
    }).join("");
    // 抖音封面是带 x-expires 的签名 URL，隔天就会失效。
    // onerror 时把 img 拿掉、保留灰底占位，避免出现破图或塌成一条细线。
    var cover = t.cover
      ? '<div class="topic-cover"><img src="' + esc(t.cover) + '" alt="" loading="lazy" ' +
        'referrerpolicy="no-referrer" onerror="this.parentNode.innerHTML=\'\u266a\'"></div>'
      : '<div class="topic-cover" aria-hidden="true">♪</div>';
    var rankCls = Number(t.rank) <= 10 ? " hot" : "";
    var vcount = t.video_count ? '<span><b>' + t.video_count + '</b> 个视频</span>' : "";
    return '<a class="topic-card" href="' + esc(t.url) + '" target="_blank" rel="noopener noreferrer" ' +
        'title="点击打开抖音热点页">' +
      '<span class="topic-rank' + rankCls + '">' + (t.rank || "·") + '</span>' +
      cover +
      '<div class="topic-main">' +
        '<div class="topic-word">' + esc(t.word) + '</div>' +
        '<div class="topic-meta">' +
          '<span>热度 <b>' + hotText(t.hot_value) + '</b></span>' +
          vcount +
          '<span>' + esc(gradeLabel) + '</span>' +
        '</div>' +
        '<div class="topic-tags">' + tags + '</div>' +
      '</div>' +
    '</a>';
  }

  function renderTopics(data) {
    if (!topicBody) return;
    var topics = (data && data.topics) || [];
    if (!topics.length) {
      topicBody.innerHTML = '<div class="topic-empty"><strong>今日暂无音乐相关热点</strong>' +
        '抖音综合热榜当前 50 条里没有命中音乐词库的话题。<br>' +
        '这不代表抓取失败 —— 热点本身波动大，隔天通常就会有。</div>';
      if (ruleExample) {
        ruleExample.textContent = "扫描时间 " + ((data && data.generated_at) || "—") +
          "，扫描 " + ((data && data.total_scanned) || 0) + " 条热榜话题，命中 0 条。";
      }
      return;
    }

    var strong = topics.filter(function (t) { return t.grade === "music"; });
    var weak = topics.filter(function (t) { return t.grade !== "music"; });

    var html = "";
    if (strong.length) {
      html += '<div class="topic-section-title"><span class="dot"></span>音乐热点' +
        '<span class="count">' + strong.length + ' 条 · 直接与歌曲/歌手/舞台相关</span></div>' +
        '<div class="topic-grid">' + strong.map(topicCard).join("") + '</div>';
    }
    if (weak.length) {
      html += '<div class="topic-section-title" style="margin-top:22px"><span class="dot" style="background:#94a3b8"></span>' +
        '可能相关<span class="count">' + weak.length + ' 条 · 命中弱信号，需人工判断</span></div>' +
        '<div class="topic-grid">' + weak.map(topicCard).join("") + '</div>';
    }
    topicBody.innerHTML = html;

    if (ruleExample) {
      ruleExample.textContent = "数据时间 " + ((data.active_time) || data.generated_at || "—") +
        "；扫描抖音综合热榜 " + (data.total_scanned || 0) + " 条，命中音乐相关 " +
        topics.length + " 条（其中直接相关 " + strong.length + " 条）。每日 9:00 自动重抓。";
    }
  }

  /* ---------------- 抖音热歌榜 ---------------- */

  function musicRow(s) {
    var rank = Number(s.rank) || 0;
    var cover = s.cover
      ? '<div class="dy-song-cover"><img src="' + esc(s.cover) + '" alt="" loading="lazy" ' +
        'referrerpolicy="no-referrer" onerror="this.style.display=\'none\'"></div>'
      : '<div class="dy-song-cover"></div>';
    var playBtn = s.preview_url
      ? '<button class="dy-song-play" type="button" data-play="1" ' +
          'data-title="' + esc(s.title) + '" data-artist="' + esc(s.artist || "") + '" ' +
          'data-audio="' + esc(s.preview_url) + '" data-url="' + esc(s.play_url || "") + '">试听</button>'
      : '<a class="dy-song-play" href="' + esc(s.play_url || "#") + '" target="_blank" rel="noopener noreferrer">打开 ↗</a>';
    return '<div class="dy-song-row">' +
      '<span class="dy-song-rank' + (rank <= 3 ? " top" : "") + '">' + (rank || "·") + '</span>' +
      cover +
      '<div class="dy-song-info">' +
        '<div class="dy-song-title" title="' + esc(s.title) + '">' + esc(s.title) + '</div>' +
        '<div class="dy-song-artist">' + esc(s.artist || "未知歌手") + '</div>' +
      '</div>' +
      playBtn +
    '</div>';
  }

  function renderMusic(data) {
    if (!dyMusicBody) return;
    var songs = (data && data.music_chart) || [];
    if (!songs.length) {
      dyMusicBody.innerHTML = '<div class="topic-empty"><strong>暂无热歌榜数据</strong>' +
        '抖音热歌榜本轮未返回内容，下次抓取会自动重试。</div>';
      return;
    }
    dyMusicBody.innerHTML = songs.map(musicRow).join("");
  }

  /* ---------------- 试听 ---------------- */

  function releasePreviewAudio() {
    previewToken += 1;
    var old = previewPlayer && previewPlayer.querySelector("audio");
    if (old) { try { old.pause(); old.currentTime = 0; } catch (e) { /* noop */ } }
    if (previewObjectUrl) {
      try { URL.revokeObjectURL(previewObjectUrl); } catch (e) { /* noop */ }
      previewObjectUrl = null;
    }
    if (previewPlayer) previewPlayer.innerHTML = "";
  }

  function closePreview() {
    if (!previewEl || previewEl.hidden) return;
    releasePreviewAudio();
    previewEl.hidden = true;
    document.body.style.overflow = "";
  }

  function openPreview(btn) {
    if (!previewEl) return;
    var title = btn.getAttribute("data-title") || "";
    var artist = btn.getAttribute("data-artist") || "";
    var audioUrl = btn.getAttribute("data-audio") || "";
    var pageUrl = btn.getAttribute("data-url") || "";

    releasePreviewAudio();
    var token = previewToken;
    if (previewTitle) previewTitle.textContent = title;
    if (previewArtist) previewArtist.textContent = artist ? artist + " · 抖音热歌榜" : "抖音热歌榜";
    if (previewTip) previewTip.hidden = true;

    if (audioUrl && previewPlayer) {
      var audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "auto";
      audio.setAttribute("referrerpolicy", "no-referrer");
      audio.src = audioUrl;
      audio.addEventListener("error", function () {
        if (token !== previewToken || !previewTip) return;
        previewTip.textContent = "直链已失效，可点右侧按钮去抖音收听。";
        previewTip.hidden = false;
      });
      previewPlayer.appendChild(audio);
    } else if (previewTip) {
      previewTip.textContent = "该歌曲暂无可播放音频，请前往抖音收听。";
      previewTip.hidden = false;
    }

    if (previewPlay) {
      previewPlay.href = pageUrl || "#";
      previewPlay.style.display = pageUrl ? "" : "none";
    }
    if (previewLink) {
      previewLink.href = "https://www.douyin.com/search/" + encodeURIComponent(title);
    }
    previewEl.hidden = false;
    document.body.style.overflow = "hidden";
    if (previewClose) previewClose.focus();
  }

  if (dyMusicBody) {
    dyMusicBody.addEventListener("click", function (event) {
      var t = event.target;
      while (t && t !== dyMusicBody && !(t.classList && t.classList.contains("dy-song-play"))) {
        t = t.parentNode;
      }
      if (t && t !== dyMusicBody && t.getAttribute && t.getAttribute("data-play")) {
        event.preventDefault();
        openPreview(t);
      }
    });
  }
  if (previewClose) previewClose.addEventListener("click", closePreview);
  if (previewEl) {
    previewEl.addEventListener("click", function (event) {
      if (event.target === previewEl) closePreview();
    });
  }
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closePreview();
  });

  /* ---------------- 载入 ---------------- */

  function load() {
    // 热点文件每天重生成，必须绕过缓存；加时间戳最稳。
    var url = "data/hot-topics.json?_t=" + Date.now();
    fetch(url, { cache: "no-store", credentials: "same-origin" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (data) {
        renderTopics(data);
        renderMusic(data);
        if (lastUpdated) {
          lastUpdated.textContent = "数据时间：" + (data.generated_at || "—");
        }
      })
      .catch(function (err) {
        if (topicBody) {
          topicBody.innerHTML = '<div class="topic-empty"><strong>热点数据读取失败</strong>' +
            '未找到 data/hot-topics.json，请确认每日 9:00 的抓取任务已运行，' +
            '或手动执行 <code>python3 scripts/fetch_douyin_hot_topics.py</code>。</div>';
        }
        if (dyMusicBody) {
          dyMusicBody.innerHTML = '<div class="topic-empty">暂无热歌榜数据</div>';
        }
        if (ruleExample) ruleExample.textContent = "读取失败：" + ((err && err.message) || err);
        if (lastUpdated) lastUpdated.textContent = "数据未就绪";
        showToast("热点数据尚未生成，请先运行抓取脚本。", true);
      });
  }

  load();
})();
