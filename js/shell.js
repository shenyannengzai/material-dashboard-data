/**
 * 应用外壳导航（2026-12-10）
 *
 * 背景：原来 11 个功能各是一个独立 html，点导航整页重载，
 * 顶栏/侧边栏跟着重画，肉眼就是「跳一下」。
 *
 * 现在：index.html 是唯一外壳，顶栏+侧边栏固定不动，
 * 内容区用 iframe 承载各功能页（懒加载 + 缓存），切回已打开的功能是瞬时的。
 * 每个功能页代码一行不动，历史链路（快照/localStorage/分享码）全部保留。
 */
(function () {
  "use strict";

  var framesHost = document.getElementById("shellFrames");
  var loading = document.getElementById("shellLoading");
  var moduleLabel = document.getElementById("shellModuleLabel");
  if (!framesHost) return;

  var DEFAULT_PAGE = "project-summary.html";
  var SC_KEY = "wb_dashboard_sharecode_v1";
  var NAV_KEY = "wb_dashboard_nav_open_v1";

  /** 入口页重定向到主看板（index.html 现在是对外统一入口） */
  function normalize(href) {
    var p = String(href || "").split("?")[0].split("#")[0];
    if (!p || p === "index.html") return DEFAULT_PAGE;
    return p;
  }

  function shareCode() {
    var m = window.location.search.match(/[?&]sharecode=([^&#]+)/i);
    if (m) {
      try { localStorage.setItem(SC_KEY, decodeURIComponent(m[1])); } catch (e) {}
      return decodeURIComponent(m[1]);
    }
    try {
      var saved = localStorage.getItem(SC_KEY);
      if (saved) return saved;
    } catch (e) {}
    // ⚠️ 2026-12-21：这里原来 return "BTK6CYLEX7"，是个**早已作废**的码，
    //    实测拿它访问返回 403「链接不完整」。一旦用户的 localStorage 被清、
    //    又是直接打开裸域名（没带 sharecode），复制出去的链接就是打不开的死链，
    //    现象和「复制了啥都没有」一模一样。
    //    现在不再编造假码：拿不到就返回空串，由调用方原样拼接 —— 至少链接里
    //    不含错误参数，用户能自己补；同时复制的仍是当前真实域名和页面。
    return "";
  }

  function currentFromUrl() {
    var m = window.location.search.match(/[?&]page=([^&#]+)/i);
    return normalize(m ? decodeURIComponent(m[1]) : DEFAULT_PAGE);
  }

  function labelOf(link) {
    if (!link) return "数据概览";
    return (link.textContent || "").replace(/\s+/g, " ").trim() || "数据概览";
  }

  // iframe 内要藏掉功能页自带的顶栏/侧栏/页脚，只留内容；
  // 同源，直接往 iframe 文档注入样式即可，不用改任何功能页。
  var EMBED_CSS = "" +
    ".topbar,.sidebar,.footer,#toast,.access-gate-overlay{display:none!important}" +
    ".app-body{padding-left:0!important;display:block!important}" +
    ".main{margin:0!important;padding:18px 24px 32px!important;max-width:none!important}" +
    "html,body{overflow:auto!important}";

  var cache = {};       // page -> { frame, ready }
  var activePage = "";

  function updateNav(page) {
    var links = document.querySelectorAll("a.side-link[href]");
    var activeLink = null;
    Array.prototype.forEach.call(links, function (a) {
      var hit = normalize(a.getAttribute("href")) === page;
      a.classList.toggle("side-link-active", hit);
      if (hit) activeLink = a;
    });
    if (moduleLabel) moduleLabel.textContent = labelOf(activeLink);

    // 当前功能所属模块恒展开（与首屏防跳脚本同一套结构）
    var group = activeLink && activeLink.closest ? activeLink.closest(".side-module-group") : null;
    if (!group) return;
    var nav = group.querySelector(".side-nav.side-subnav");
    var btn = group.querySelector(".side-module-toggle-head");
    if (nav) {
      nav.hidden = false;
      nav.style.transition = "";
    }
    group.classList.add("side-module-open");
    if (btn) btn.setAttribute("aria-expanded", "true");
    // 切页展开的模块也记下来，刷新后保持一致（与 toggle 共用 NAV_KEY）
    saveOpenNavIds();
  }

  function decorate(frame, page) {
    var d;
    try { d = frame.contentDocument; } catch (e) { return; }
    if (!d) return;
    var style = d.createElement("style");
    style.setAttribute("data-shell-embed", "1");
    style.textContent = EMBED_CSS;
    (d.head || d.documentElement).appendChild(style);

    // iframe 内的站内链接交回外壳处理，避免在内容区里再整页跳转
    Array.prototype.forEach.call(d.querySelectorAll('a[href$=".html"],a[href*=".html?"]'), function (a) {
      var href = a.getAttribute("href") || "";
      if (/^(https?:|#)/i.test(href)) return;
      a.addEventListener("click", function (e) {
        e.preventDefault();
        navigate(href, true);
      });
    });
  }

  function makeFrame(page) {
    var wrap = document.createElement("div");
    wrap.className = "shell-frame";
    wrap.setAttribute("data-page", page);
    wrap.hidden = page !== activePage;

    var frame = document.createElement("iframe");
    frame.setAttribute("title", labelOf(document.querySelector('a.side-link[href="' + page + '"]')));
    frame.setAttribute("scrolling", "yes");
    frame.src = page + "?sharecode=" + encodeURIComponent(shareCode()) + "&embed=1";

    var entry = { wrap: wrap, frame: frame, ready: false };
    cache[page] = entry;

    frame.addEventListener("load", function () {
      entry.ready = true;
      decorate(frame, page);
      if (page === activePage) {
        if (loading) loading.hidden = true;
        wrap.hidden = false;
      }
    });

    wrap.appendChild(frame);
    framesHost.appendChild(wrap);
    return entry;
  }

  function navigate(href, push) {
    var page = normalize(href);
    if (!page || !/\.html$/i.test(page)) return;
    if (page === activePage) return;

    activePage = page;
    updateNav(page);

    // 记录当前功能到 URL：刷新、复制地址都能回到这一页
    if (push) {
      try {
        var u = new URL(window.location.href);
        u.searchParams.set("page", page);
        history.pushState({ page: page }, "", u.pathname + u.search + u.hash);
      } catch (e) { /* 老浏览器忽略 */ }
    }

    var anyReady = false;
    Array.prototype.forEach.call(framesHost.children, function (el) {
      var p = el.getAttribute("data-page");
      var entry = cache[p];
      var show = p === page;
      el.hidden = !show;
      if (show && entry && entry.ready) anyReady = true;
    });

    var target = cache[page];
    if (!target) {
      if (loading) loading.hidden = false;
      makeFrame(page);
    } else if (!anyReady) {
      if (loading) loading.hidden = false;
    } else if (loading) {
      loading.hidden = true;
    }
  }

  function bindNav() {
    Array.prototype.forEach.call(document.querySelectorAll("a.side-link[href]"), function (a) {
      a.addEventListener("click", function (e) {
        var href = a.getAttribute("href") || "";
        if (!/\.html/.test(href) || /^https?:/i.test(href)) return;
        e.preventDefault();
        navigate(href, true);
      });
    });
  }

  /**
   * 一级模块的展开/收起（2026-12-11 补）。
   * 原先这段逻辑在 share.js 的 bindSidebarAccordion()，但外壳 index.html
   * 只引 shell.js、没引 share.js —— 结果「投创每日互通」「创意洞察」
   * 两个模块标题点了没反应，只有 HTML 里写死 open 的「创意数据」能看。
   * 这里补一个自包含版本，读写同一个 NAV_KEY，跨页/刷新保持一致。
   */
  var NAV_TRANSITION_MS = 320;
  function setGroupOpen(group, open) {
    var btn = group.querySelector(".side-module-toggle-head");
    var nav = group.querySelector(".side-nav.side-subnav");
    if (!btn || !nav) return;
    if (nav.__wbNavTimer) { clearTimeout(nav.__wbNavTimer); nav.__wbNavTimer = null; }
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      nav.hidden = false;
      void nav.offsetHeight;
      group.classList.add("side-module-open");
    } else {
      group.classList.remove("side-module-open");
      nav.__wbNavTimer = setTimeout(function () {
        if (!group.classList.contains("side-module-open")) nav.hidden = true;
        nav.__wbNavTimer = null;
      }, NAV_TRANSITION_MS);
    }
    saveOpenNavIds();
  }

  function saveOpenNavIds() {
    var ids = [];
    Array.prototype.forEach.call(document.querySelectorAll(".side-module-group"), function (g) {
      if (!g.classList.contains("side-module-open")) return;
      var nav = g.querySelector(".side-nav.side-subnav");
      if (nav && nav.id) ids.push(nav.id);
    });
    try { localStorage.setItem(NAV_KEY, JSON.stringify(ids)); } catch (e) {}
  }

  function bindModuleToggles() {
    Array.prototype.forEach.call(document.querySelectorAll(".side-module-toggle-head"), function (btn) {
      btn.addEventListener("click", function () {
        var group = btn.closest ? btn.closest(".side-module-group") : null;
        if (!group) return;
        setGroupOpen(group, btn.getAttribute("aria-expanded") !== "true");
      });
    });
  }

  // 外壳顶栏的分享按钮：复制「外壳 + 当前功能」，而不是 iframe 内的独立页
  //
  // ⚠️ 2026-12-21 修：原来这段代码有两个致命问题，导致用户点「分享链接」
  //    看到"已复制"、实际剪贴板却是空的（用户原话「复制了啥都没有」）：
  //
  //    1) 失败也报成功：
  //       navigator.clipboard.writeText(link).then(done, function(){ done(); });
  //       reject 分支同样调 done()，而 done() 会把按钮改成「已复制」。
  //       Clipboard API 在非安全上下文、无用户手势、权限被拒、
  //       或 Safari/微信内置浏览器里都会 reject —— 用户完全不知道没复制上。
  //
  //    2) 提示永远不出现：
  //       done() 里先判断 window.Toast，但本项目**根本没有 Toast 模块**
  //       （全站搜不到 window.Toast 的定义），所以只剩改按钮文字这一条路，
  //       而按钮文字 1.6 秒后也不复原，看不出真假。
  //
  //    现在的策略：先试同步的 execCommand（最兼容，且能拿到真实返回值），
  //    失败再试异步 Clipboard API，两个都不行就**如实告知并弹出链接**
  //    让用户手动复制 —— 宁可说清失败，也不假装成功。
  function bindShellShare() {
    var btn = document.querySelector('[data-copy-share]');
    if (!btn) return;

    function flash(text) {
      if (!btn.dataset.originHtml) btn.dataset.originHtml = btn.innerHTML;
      var icon = btn.querySelector("svg");
      btn.innerHTML = (icon ? icon.outerHTML + " " : "") + text;
      clearTimeout(btn.__wbFlashTimer);
      btn.__wbFlashTimer = setTimeout(function () {
        btn.innerHTML = btn.dataset.originHtml;
      }, 2600);
    }

    // 同步复制：返回 true/false，结果可信
    function copySync(text) {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "0";
        ta.style.left = "0";
        ta.style.opacity = "0";
        ta.style.pointerEvents = "none";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        try { ta.setSelectionRange(0, ta.value.length); } catch (e) {}
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        return ok;
      } catch (e) {
        return false;
      }
    }

    // 兜底：把链接摊开给用户手动复制
    function showManual(link) {
      try {
        window.prompt("自动复制被浏览器拦下了，请按 ⌘C 复制下面的链接：", link);
      } catch (e) {
        alert("自动复制失败，请手动复制：\n" + link);
      }
      flash("请手动复制");
    }

    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopImmediatePropagation();
      var m = String(window.location.pathname || "").match(/\/([^\/?#]+\.html)$/i);
      var base = window.location.origin + (m ? m[0].replace(m[1], "") : "/");
      var sc = shareCode();
      var link = base + "index.html?page=" + encodeURIComponent(activePage || "");
      // 只有真拿到访问码才拼进去，避免生成 "...&sharecode=" 这种残缺链接
      if (sc) link += "&sharecode=" + encodeURIComponent(sc);

      // 拿不到访问码时明确提醒：这样的链接打不开（服务端会返回 403）
      if (!sc) {
        try {
          window.prompt("当前页面没有访问码，复制出的链接可能打不开。\n"
            + "建议从带 sharecode 的完整分享链接进入后再复制。\n\n"
            + "当前可用链接：", link);
        } catch (e) {}
        flash("缺访问码");
        return;
      }

      // ① 同步方式优先：返回值可信，失败能立刻知道
      if (copySync(link)) {
        flash("已复制");
        return;
      }
      // ② 退到异步 Clipboard API
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(function () {
          flash("已复制");
        }, function () {
          showManual(link);          // ← 关键：reject 不再假装成功
        });
        return;
      }
      // ③ 两种都不行
      showManual(link);
    }, true);
  }

  window.addEventListener("popstate", function () {
    navigate(currentFromUrl(), false);
  });

  // 同步执行：在首屏防跳脚本的 DOMContentLoaded 回调之前就把 active 定好，
  // 避免「先画默认态再切」的闪烁。
  bindNav();
  bindModuleToggles();
  bindShellShare();
  navigate(currentFromUrl(), false);

  window.Shell = {
    navigate: function (page) { navigate(page, true); },
    current: function () { return activePage; }
  };
})();
