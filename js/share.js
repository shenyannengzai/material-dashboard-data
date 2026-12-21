/**
 * 分享链接守卫
 * 站点通过 sharecode 参数控制访问（飞书/微信等转发时容易丢失问号后的参数）。
 * 本模块负责：
 *   1) 记住当前链接里的 sharecode（URL > 本地缓存 > 内置默认值）
 *   2) 自动给站内导航链接补上 sharecode，避免点「每日 TOP20」回到首页时变成 403
 *   3) 提供「复制分享链接」入口，让用户拿到可直接转发的完整链接
 */
(function () {
  // 发布链接的默认分享码；当 URL 与本地缓存都没有时使用。
  //
  // ⚠️ 2026-12-21：原来这里写死 "BTK6CYLEX7"，但**该码早已作废**，
  //    实测用它访问返回 403「链接不完整」。结果是：用户清过缓存、
  //    或直接打开裸域名后点「分享链接」，复制出去的就是死链 ——
  //    现象正是「复制了啥都没有」。
  //    改成空串后，拼接逻辑会跳过 sharecode 参数（见 appendCode / fullLink），
  //    不会再生成带错误码的链接，也不会把站内跳转带歪。
  var DEFAULT_SHARE_CODE = "";
  var STORAGE_KEY = "wb_dashboard_sharecode_v1";
  // 分享链接的域名来源（2026-12-10 改）：
  //
  // 原实现把域名写死为 github.io。GitHub Pages 在国内实测 5 次里 3 次 20 秒超时，
  // 而站点已迁到国内节点，写死旧域名会让「从新域名点分享 → 又复制出慢链接」。
  // 现在：线上环境一律用**当前页面所在域名**，新域名发布后自动生效、无需改代码；
  //      只有本地预览（127.0.0.1 / localhost）才回落到固定域名，
  //      避免把只有自己能访问的地址发给同事。
  var FALLBACK_ORIGIN = "https://shenyannengzai.github.io/material-dashboard-data";

  function isLocalOrigin(origin) {
    return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:\d+)?$/i.test(origin || "") ||
      /\/preview\//i.test(window.location.pathname || "");
  }

  function publicOrigin() {
    try {
      var origin = window.location.origin || "";
      // 只接受 http(s)。file:// 等协议没有可分享的域名，走回落。
      if (/^https?:\/\//i.test(origin) && !isLocalOrigin(origin)) return origin;
    } catch (e) { /* 忽略 */ }
    return FALLBACK_ORIGIN;
  }

  function fromUrl() {
    try {
      var m = window.location.search.match(/[?&]sharecode=([^&#]+)/i);
      return m ? decodeURIComponent(m[1]) : "";
    } catch (e) { return ""; }
  }

  function readCode() {
    var code = fromUrl();
    if (code) {
      try { window.localStorage.setItem(STORAGE_KEY, code); } catch (e) {}
      return code;
    }
    try {
      var saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) return saved;
    } catch (e) {}
    return DEFAULT_SHARE_CODE;
  }

  var shareCode = readCode();

  function appendCode(url) {
    if (!url) return url;
    // 只处理站内相对链接，外部链接 / 锚点 / JS 不动
    if (/^(https?:|mailto:|tel:|javascript:|#|\/\/)/i.test(url)) return url;
    // 没有有效访问码时不要硬拼，否则会生成 "?sharecode=" 这种残缺参数
    if (!shareCode) return url;
    var sep = url.indexOf("?") >= 0 ? "&" : "?";
    return url + sep + "sharecode=" + encodeURIComponent(shareCode);
  }

  /** 给站内导航链接补上 sharecode，并拦截动态写入后的链接 */
  function patchNavLinks() {
    Array.prototype.forEach.call(document.querySelectorAll("a.side-link[href], a.top-nav-link[href]"), function (a) {
      var href = a.getAttribute("href") || "";
      if (href.indexOf("sharecode=") !== -1) return;
      a.setAttribute("href", appendCode(href));
    });
  }

  /** 展开/收起一个一级模块，带平滑过渡；不影响其他模块的展开状态 */
  var NAV_TRANSITION_MS = 320;
  function setGroupOpen(group, open, animate) {
    var btn = group.querySelector(".side-module-toggle-head");
    var nav = group.querySelector(".side-nav.side-subnav");
    if (!btn || !nav) return;
    if (nav.__wbNavTimer) { clearTimeout(nav.__wbNavTimer); nav.__wbNavTimer = null; }
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      nav.hidden = false;
      if (animate) {
        // 先让浏览器应用折叠态样式，再加展开态，确保过渡动画生效
        void nav.offsetHeight;
      } else {
        nav.style.transition = "none";
      }
      group.classList.add("side-module-open");
      if (!animate) {
        window.requestAnimationFrame(function () { nav.style.transition = ""; });
      }
    } else {
      group.classList.remove("side-module-open");
      if (animate) {
        nav.__wbNavTimer = setTimeout(function () {
          if (!group.classList.contains("side-module-open")) nav.hidden = true;
          nav.__wbNavTimer = null;
        }, NAV_TRANSITION_MS);
      } else {
        nav.hidden = true;
      }
    }
  }

  function sidebarGroups() {
    return Array.prototype.slice.call(document.querySelectorAll(".side-module-group"));
  }

  /** 记住展开的一级模块，跨页面跳转后仍保留 */
  var NAV_STATE_KEY = "wb_dashboard_nav_open_v1";
  function navId(group) {
    var nav = group.querySelector(".side-nav.side-subnav");
    return nav && nav.id ? nav.id : "";
  }
  function readOpenNavIds() {
    try {
      var raw = window.localStorage.getItem(NAV_STATE_KEY);
      if (!raw) return null;
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : null;
    } catch (e) { return null; }
  }
  function saveOpenNavIds() {
    try {
      var ids = sidebarGroups().filter(function (g) {
        return g.classList.contains("side-module-open");
      }).map(navId).filter(Boolean);
      window.localStorage.setItem(NAV_STATE_KEY, JSON.stringify(ids));
    } catch (e) {}
  }

  function bindSidebarAccordion() {
    Array.prototype.forEach.call(document.querySelectorAll(".side-module-toggle-head"), function (btn) {
      btn.addEventListener("click", function () {
        var group = btn.closest ? btn.closest(".side-module-group") : null;
        if (!group) return;
        // 只切换当前模块，其他已展开的模块保持展开
        setGroupOpen(group, btn.getAttribute("aria-expanded") !== "true", true);
        saveOpenNavIds();
      });
    });
  }

  /** 恢复上次展开的模块；当前页模块已由 HTML 预设，避免首屏再变化造成跳动 */
  function syncActiveSidebarGroup() {
    var groups = sidebarGroups();
    if (!groups.length) return;
    var saved = readOpenNavIds();
    var active = document.querySelector(".side-link-active");
    var activeGroup = active && active.closest ? active.closest(".side-module-group") : null;

    groups.forEach(function (g) {
      // 当前页所属模块：HTML 已预设展开，不重复操作
      if (g === activeGroup) {
        if (!g.classList.contains("side-module-open")) setGroupOpen(g, true, false);
        return;
      }
      // 其他模块：按本地记录恢复，未记录的保持 HTML 默认折叠
      if (!!saved && saved.indexOf(navId(g)) !== -1 && !g.classList.contains("side-module-open")) {
        setGroupOpen(g, true, false);
      }
    });
    saveOpenNavIds();
  }

  /** 当前页面可对外转发的完整链接。
   *
   *  2026-12-07 修正：原实现用 window.location.origin 作为域名，
   *  导致「在旧域名上点分享 → 复制出旧域名地址 → 打开还是旧版」的死循环。
   *  现在线上环境一律指向**当前所在域名**（publicOrigin()），本地预览才用固定回落域名，
   *  保证转发出去的永远是同一个可用地址。
   *
   *  路径也只取文件名再拼接，避免项目站点子路径 /material-dashboard-data
   *  与当前 pathname 重复叠加。
   *
   *  2026-12-08 新增 publicOnly 参数（页面上用 data-public-share="1" 开启）：
   *  公开看板（song-picks-board.html）本身免授权，链接里不该再挂 sharecode。
   *  挂着码转发有两个坏处：① 对方看到一长串乱码似的参数，会以为需要申请；
   *  ② sharecode 是我们的访客凭据，公开页面上散播等于把门禁码贴在墙上。
   *  所以公开模式下只拼域名 + 文件名，干净地址。 */
  function fullLink(page, publicOnly) {
    // 目标文件名优先级：显式传入 > 当前页面文件名 > index.html
    var name = page;
    if (!name) {
      var m = String(window.location.pathname || "").match(/\/([^\/?#]+\.html)$/i);
      name = m ? m[1] : "index.html";
    }
    /* 2026-12-10 新增资产版本参数：
     * GitHub Pages 对 html/js 一律下发 cache-control: max-age=600，而 html 与 js
     * 的 URL 是固定的，无法像数据那样靠 ?v=版本号失效。改了 js 后，别人点旧链接
     * 打到的还是自己浏览器缓存里的旧脚本 —— 表现就是「我改了，他打开还是老的」，
     * 而且等 10 分钟也未必好（浏览器可能压根不发请求）。
     * 把资产版本（assetVersion，由页面在 script 标签上声明）拼进分享链接：
     * 版本一变链接就变，浏览器视为新 URL，必然重新拉取。
     * 这样「复制分享链接」出去的永远是当前这一版的地址，不需要教人清缓存。 */
    var ver = readAssetVersion();
    // 没访问码就不拼 sharecode（留空比拼个错码强，错码会直接 403）
    var tail = (publicOnly || !shareCode)
      ? ""
      : "?sharecode=" + encodeURIComponent(shareCode);
    if (ver) tail += (tail ? "&" : "?") + "av=" + encodeURIComponent(ver);
    return publicOrigin() + "/" + name + tail;
  }

  /**
   * 读取页面声明的资产版本。
   *
   * 顺序：<html data-asset-ver> ＞ <meta name="asset-version"> ＞ 页面里最大的 ?v=。
   *
   * 为什么 data-asset-ver 排第一：它是 push_site.py 按「js/css + html 内容」算出来的
   * 真实版本摘要，也是页面自检（checkAssetVersion）比对用的同一个值。之前漏了这一步，
   * 回落到「最大的 ?v=」，结果拿到的是样式表的 ?v=54 之类，拼出来的 av 数是假的
   * （实测生成过 av=v20261210052932），链接自带版本等于失效。
   */
  function readAssetVersion() {
    try {
      var root = document.documentElement.getAttribute("data-asset-ver");
      if (root) return root;
      var meta = document.querySelector('meta[name="asset-version"]');
      if (meta && meta.getAttribute("content")) return meta.getAttribute("content");
      // 最后兜底：用页面里最大的 ?v= 值（间接反映这一版的新旧）
      var max = 0;
      Array.prototype.forEach.call(document.querySelectorAll("script[src], link[href]"), function (n) {
        var url = n.getAttribute("src") || n.getAttribute("href") || "";
        var m = url.match(/[?&]v=(\d+)/);
        if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
      });
      return max ? "v" + max : "";
    } catch (e) { return ""; }
  }

  function toast(msg, isError) {
    var el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.className = isError ? "toast error" : "toast";
    el.hidden = false;
    setTimeout(function () { el.hidden = true; }, 3600);
  }

  /**
   * 复制文本到剪贴板。
   *
   * 自带实现，不依赖 table-copy.js（部分页面没有引入它，导致复制必然失败）：
   *   1. 先在点击手势的同步栈里用 execCommand，最稳，不依赖权限
   *   2. 不行再用异步剪贴板 API
   */
  function copyInstant(text) {
    // ① 同步 execCommand：必须在用户手势的同步调用里执行
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.left = "-9999px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try { ta.setSelectionRange(0, ta.value.length); } catch (e) { /* 忽略 */ }
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) return true;
    } catch (e) { /* 继续尝试下一种方式 */ }

    // ② 异步剪贴板 API
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      var host = String(text || "").split("/")[2] || "";
      navigator.clipboard.writeText(text).then(function () {
        toast("已复制新地址（" + host + "），粘贴即可分享");
      }).catch(function () {
        toast("复制失败，请手动复制：" + text, true);
      });
      return "async";
    }
    return false;
  }

  /** 复制成功后在按钮上给一个短暂的文字反馈（保留图标） */
  function flashButton(btn, ok) {
    if (!btn) return;
    if (!btn.dataset.originHtml) btn.dataset.originHtml = btn.innerHTML;
    var icon = btn.querySelector("svg");
    var label = ok ? "已复制" : "复制失败";
    if (icon) {
      btn.innerHTML = icon.outerHTML + " " + label;
    } else {
      btn.textContent = label;
    }
    clearTimeout(btn.__wbFlashTimer);
    btn.__wbFlashTimer = setTimeout(function () {
      btn.innerHTML = btn.dataset.originHtml;
    }, 1600);
  }

  function bindCopyButtons() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-copy-share]"), function (btn) {
      btn.addEventListener("click", function () {
        // data-public-share="1"：公开看板，复制不带访问码的干净链接
        var isPublic = btn.getAttribute("data-public-share") === "1";
        var link = fullLink(btn.getAttribute("data-copy-share") || "", isPublic);
        var result = copyInstant(link);
        // 提示里带上域名，方便一眼确认复制的是新地址而非旧域名
        var host = (link.split("/")[2] || "");

        if (result === true) {
          toast(isPublic
            ? "已复制公开链接（" + host + "），任何人打开即可查看"
            : "已复制新地址（" + host + "），粘贴到飞书即可分享");
          flashButton(btn, true);
        } else if (result === "async") {
          // 异步路径的提示由 copyInstant 内部负责
          flashButton(btn, true);
        } else {
          toast("复制失败，请手动复制：" + link, true);
          flashButton(btn, false);
        }
      });
    });
  }

  /** 把当前页的高亮项滚进侧边栏可视区。
   *
   *  侧边栏是 position:fixed + overflow-y:auto 的独立滚动容器，换页后
   *  浏览器只保证「页面」滚到顶，不会替你滚动侧栏内部，
   *  所以下方模块里的看板被选中时，高亮项常常落在看不见的位置。 */
  function scrollActiveIntoView() {
    var active = document.querySelector(".side-link-active");
    if (!active) return;
    var box = active.closest ? active.closest(".sidebar") : null;
    if (!box) return;
    if (box.scrollHeight <= box.clientHeight + 1) return;   // 没有溢出就不用动

    var a = active.getBoundingClientRect();
    var b = box.getBoundingClientRect();
    var pad = 12;
    var base = box.scrollTop + (a.top - b.top);
    var target;

    if (a.top < b.top + pad) {
      target = base - pad;                              // 在上方被裁掉：滚上来
    } else if (a.bottom > b.bottom - pad) {
      target = base + a.height + pad - box.clientHeight; // 在下方被裁掉：滚下去
    } else {
      return;                                            // 已完整可见
    }

    // 用 auto 而非 smooth：换页瞬间的平滑滚动反而像"页面在动"
    try {
      box.scrollTo({ top: Math.max(0, target), behavior: "auto" });
    } catch (e) {
      box.scrollTop = Math.max(0, target);
    }
  }

  /* ---------- 本机脚本版本自检（解决「改了 js，别人打开还是老页面」）----------

   GitHub Pages 对 html/js 下发 cache-control: max-age=600，而这两类文件的 URL 是
   固定的，没法像数据那样用 ?v= 让 CDN 失效。改完 js 之后，访客浏览器里留着的旧
   副本可能很久都不更新——他看到的还是旧表头、旧规则，而我们这边查数据全都正常。

   这里不指望用户去清缓存，改成页面自己发现「我这版脚本比服务器旧」时主动刷新：
     1) 每个页面在 <html data-asset-ver="…"> 上声明本版脚本版本（构建时写死）；
     2) 打开时用一个带唯一参数的请求取 data/asset-version.json（CDN 缓存不生效）；
     3) 服务器版本更新 → location.replace 强制重载一次（带 ?av= 参数绕过缓存）。

   只刷一次：用 sessionStorage 记住已刷过的目标版本，避免 CDN 尚未回源时无限刷新。 */
  var ASSET_VER_URL = "data/asset-version.json";
  var ASSET_VER_KEY = "wb_asset_ver_switched";

  function localAssetVer() {
    try {
      return document.documentElement.getAttribute("data-asset-ver") || "";
    } catch (e) { return ""; }
  }

  function checkAssetVersion() {
    var mine = localAssetVer();
    if (!mine) return;                       // 页面没声明就不管，避免误刷
    var url = ASSET_VER_URL + "?_t=" + Date.now();
    fetch(url, { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        var latest = data && data.version;
        if (!latest || latest === mine) return;
        /* 2026-12-10 修正：这里原来写的是 String(latest) <= String(mine) 就 return，
         * 前提是「版本号是 YYYYMMDDHHmmss 时间戳，可直接比大小」。
         * 但版本号后来改成了内容摘要（md5 前 12 位，如 4c393020e0b9），
         * 摘要之间没有大小关系——新摘要在字典序上恰好小于旧摘要时，
         * 这里会认定「服务器不比本机新」而直接不刷新，访客永远卡在旧版。
         *
         * 实测就是这个 bug 让「非本地浏览器看不到亢宇」：本机 localStorage 里
         * 早就是当前版（显示正常），别人机器上留着某个旧摘要，新摘要比它小，
         * 于是永远不触发重载。摘要只表示相等/不相等，不表示先后。
         * 现在：只要不相等就认为有新版本，刷新一次（有 sessionStorage 防重复）。 */
        var switched = "";
        try { switched = sessionStorage.getItem(ASSET_VER_KEY) || ""; } catch (e) {}
        if (switched === String(latest)) return;  // 这一版已经刷过一次，别再刷
        try { sessionStorage.setItem(ASSET_VER_KEY, String(latest)); } catch (e) {}
        var u = new URL(window.location.href);
        u.searchParams.set("av", String(latest));
        window.location.replace(u.toString());
      })
      .catch(function () { /* 取不到就算了，正常渲染 */ });
  }

  function init() {
    patchNavLinks();
    bindSidebarAccordion();
    syncActiveSidebarGroup();
    scrollActiveIntoView();
    bindCopyButtons();
    checkAssetVersion();
    // 字体/图标加载完后尺寸可能变化，再校正一次（此时无平滑动画，不产生跳动）
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(scrollActiveIntoView).catch(function () {});
    }
    window.addEventListener("load", scrollActiveIntoView);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.ShareLink = {
    code: shareCode,
    fullLink: fullLink,
    patchNavLinks: patchNavLinks
  };
})();
