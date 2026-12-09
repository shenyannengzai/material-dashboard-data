/**
 * 数据快照加载器（唯一数据通道：看板自有域名）
 *
 * 数据从站点自身的 data/ 目录读取，与页面同源：
 *   - data/meta.json      版本号与统计（决定缓存失效）
 *   - data/daily.json / review.json / biweekly.json / rules.json / charts.json
 *   - data/snap.js        合并数据包（一次性拿全量，减少请求数）
 *
 * 为什么不再走外部托管（GitHub Pages / GitHub API）：
 *   1) 仓库是公开的，任何人都能直接下载全部消耗明细，绕过了看板门禁；
 *   2) 依赖外网可用性，github.io 在国内会间歇性 502，API 还有匿名限流；
 *   3) 同域读取天然带上站点的鉴权 cookie（__wb_rsc），数据受门禁保护。
 *
 * 鉴权说明：站点由服务端按 sharecode 校验，首次带 ?sharecode=... 打开页面后
 * 服务端会种下 HttpOnly cookie __wb_rsc；此后同源的 data/* 请求自动携带该
 * cookie 并通过校验，因此这里无需（也无法）手动附加 sharecode。
 */
window.Snapshot = (function () {
  "use strict";

  var BASE = "data/";
  // 2026-12-09：补完历史签名后 snap.js 从 948 KB 涨到 1.28 MB（gzip 后约 235 KB）。
  // 原来 8 秒在 GitHub Pages 冷启动（边缘未预热，TTFB 实测 0.4~9.1s）时已经贴边，
  // 文件再涨就直接超时，整条快照链路静默失败、页面回落到 1 天种子数据。
  // 调高到 15 秒；真正取不到时下面的重试与分文件兜底仍会接管，不会无限等。
  var TIMEOUT_MS = 15000;
  var meta = null;
  var metaPromise = null;
  var cache = {};
  var bundle = null;      // data/snap.js 解出的合并数据包
  var bundlePromise = null;

  /**
   * 带超时 + 重试的 JSON 读取；任何异常最终都归为 null。
   *
   * 为什么必须重试：站点在 GitHub Pages，冷缓存时 TTFB 实测 0.4s ~ 9.1s
   * （CDN 边缘未预热）。原先单次 8s 超时，一超时 meta 就是 null，整条快照
   * 链路静默失败，页面回落到只有 1 天的种子数据 —— 新访客会看到
   * 「TOP10 只有 1 天 / 消耗只有 2 万」，而实际有 13 天 / 18 万。
   * 首次超时后边缘通常已经热了，第二次往往几十毫秒就返回，所以重试很划算。
   */
  function fetchOnce(url, noStore) {
    var opts = { cache: noStore ? "no-store" : "default", credentials: "same-origin" };
    var timer = null;
    var abort = null;
    if (typeof AbortController !== "undefined") {
      abort = new AbortController();
      opts.signal = abort.signal;
    }
    var req = fetch(url, opts).then(function (res) {
      if (!res || !res.ok) return null;
      return res.json();
    });

    var timeout = new Promise(function (resolve) {
      timer = setTimeout(function () {
        if (abort) { try { abort.abort(); } catch (e) { /* 忽略 */ } }
        resolve(null);
      }, TIMEOUT_MS);
    });

    return Promise.race([req, timeout]).then(function (data) {
      if (timer) clearTimeout(timer);
      return data;
    }).catch(function () {
      if (timer) clearTimeout(timer);
      return null;
    });
  }

  function fetchJSON(url, noStore) {
    var tries = 3;

    function attempt(n) {
      // 重试时换个唯一参数，避免命中的还是那份慢响应/超时缓存
      var u = n === 0 ? url : url + (url.indexOf("?") < 0 ? "?" : "&") + "_r=" + n;
      return fetchOnce(u, noStore).then(function (data) {
        if (data || n + 1 >= tries) return data;
        var gap = 300 * (n + 1);
        return new Promise(function (r) { setTimeout(r, gap); }).then(function () {
          return attempt(n + 1);
        });
      });
    }

    return attempt(0);
  }


  function loadMeta() {
    if (meta) return Promise.resolve(meta);
    if (metaPromise) return metaPromise;
    // 关键：meta.json 决定后面所有数据文件该取哪个版本，它一旦读到旧的，
    // 整个页面就会按旧版本号去取旧 snap.js —— 表现就是「明明更新了，页面还是旧数据」。
    // GitHub Pages 的 CDN 对 .json 下发 cache-control: max-age=600（实测），
    // 而我们无法改响应头，只能让 URL 每次不同来绕开缓存。
    // 注意：只给 meta.json 加，其他文件靠 version 参数本身就够。
    var bust = "?_t=" + Date.now();
    metaPromise = fetchJSON(BASE + "meta.json" + bust, true).then(function (data) {
      meta = data && data.version ? data : null;
      return meta;
    });
    return metaPromise;
  }

  /** 按快照版本号取本地文件：数据没变就一直走浏览器缓存，变了立刻失效 */
  function loadFile(name) {
    if (cache[name]) return Promise.resolve(cache[name]);
    return loadMeta().then(function (info) {
      if (!info) return null;
      var url = BASE + name + "?v=" + encodeURIComponent(info.version);
      return fetchJSON(url, false).then(function (data) {
        if (data) cache[name] = data;
        return data;
      });
    });
  }

  /**
   * 合并数据包 data/snap.js：一次请求拿全量，避免 5 个 JSON 各发一次。
   * 用 <script> 而非 fetch 读取，这样即使某天文件被换成 JSON 内容也不会解析失败，
   * 且不受 fetch 的 JSON 解析限制；失败时上面的分文件方式仍可兜底。
   */
  function loadBundle() {
    if (bundle) return Promise.resolve(bundle);
    if (bundlePromise) return bundlePromise;
    bundlePromise = loadMeta().then(function (info) {
      if (!info) return null;
      return loadBundleAt(info.version, false).then(function (data) {
        // 版本一致性校验：GitHub Pages 的 CDN 对 snap.js 也下发 max-age=600，
        // 而且它按「路径」缓存，?v= 参数根本不会让它失效（实测 age 依旧在涨）。
        // 结果就是 meta 已经是新版本，snap.js 却还是 10 分钟内的旧内容，
        // 页面于是显示旧数据 —— 这正是「明明更新了看不到」的根因。
        // 发现版本对不上就再加一个唯一参数重取一次，逼 CDN 回源。
        if (data && data.version && String(data.version) !== String(info.version)) {
          return loadBundleAt(info.version, true);
        }
        return data;
      });
    }).then(function (data) {
      // 只在真的拿到数据时缓存。原先无条件缓存，一旦某次超时把 promise 钉成 null，
      // 之后所有 loadDaily/loadReview 都会立刻拿到 null，重试也没有意义 ——
      // 页面就永久停在种子数据上，得刷新才行。
      if (data) bundle = data;
      else bundlePromise = null;
      return data;
    });
    return bundlePromise;
  }

  /** 取 snap.js；bust=true 时附加唯一参数，用于突破 CDN 缓存 */
  function loadBundleAt(version, bust) {
    return new Promise(function (resolve) {
      var done = false;
      var el = document.createElement("script");
      var timer = setTimeout(function () { finish(null); }, TIMEOUT_MS);
      function finish(value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!value && el.parentNode) el.parentNode.removeChild(el);
        resolve(value);
      }
      el.async = true;
      var url = BASE + "snap.js?v=" + encodeURIComponent(version);
      if (bust) url += "&_b=" + Date.now();
      el.src = url;
      // 重取前先清空，否则旧脚本刚赋的值会被误判成新结果
      if (bust) { try { window.__SNAPSHOT__ = null; } catch (e) { /* 忽略 */ } }
      el.onload = function () {
        var data = window.__SNAPSHOT__ || null;
        finish(data && data.version ? data : null);
      };
      el.onerror = function () { finish(null); };
      document.head.appendChild(el);
    });
  }

  function pickBundle(field) {
    return loadBundle().then(function (data) {
      if (!data) return null;
      var map = data[field];
      if (!map || typeof map !== "object") return null;
      return Object.keys(map).length ? map : null;
    });
  }

  function pickLocal(container, key) {
    return loadFile(container).then(function (data) {
      if (!data) return null;
      var map = data[key];
      if (!map || typeof map !== "object") return null;
      return Object.keys(map).length ? map : null;
    });
  }

  /** 快照里的最新更新时间，用于和本地数据比较新旧 */
  function latestStamp(map, field) {
    var best = "";
    Object.keys(map || {}).forEach(function (k) {
      var v = map[k] && map[k][field];
      if (v && String(v) > best) best = String(v);
    });
    return best;
  }

  return {
    /** 兼容旧调用：现在数据都在本站，恒为 false（不再有"远端"概念） */
    isRemote: function () { return false; },
    /** 兼容旧调用：等合并包就绪（成功失败都 resolve） */
    waitRemote: function () { return loadBundle().then(function () { return bundle; }); },
    /** 兼容旧调用：不再有外部数据源，返回空串 */
    remoteBase: function () { return Promise.resolve(""); },
    /** 快照是否可用（meta.json 能读到即视为可用） */
    available: function () {
      return loadMeta().then(function (info) { return Boolean(info); });
    },
    meta: function () { return loadMeta(); },
    version: function () {
      return loadMeta().then(function (info) { return info ? info.version : ""; });
    },
    /** 兼容旧调用：返回快照生成时间（本站快照即"最新"） */
    remoteGeneratedAt: function () {
      return loadMeta().then(function (info) { return (info && info.generated_at) || ""; });
    },
    loadDaily: function () {
      return pickBundle("daily").then(function (m) { return m || pickLocal("daily.json", "dates"); });
    },
    loadReview: function () {
      return pickBundle("review").then(function (m) { return m || pickLocal("review.json", "dates"); });
    },
    loadBiweekly: function () {
      return pickBundle("biweekly").then(function (m) { return m || pickLocal("biweekly.json", "periods"); });
    },
    loadRules: function () {
      return loadBundle().then(function (data) {
        if (data && Array.isArray(data.rules) && data.rules.length) return data.rules;
        return loadFile("rules.json").then(function (rows) {
          return Array.isArray(rows) && rows.length ? rows : null;
        });
      });
    },
    loadCharts: function () {
      return loadBundle().then(function (data) {
        if (data && Array.isArray(data.charts) && data.charts.length) return data.charts;
        return loadFile("charts.json").then(function (d) {
          var rows = d && d.rows;
          return Array.isArray(rows) && rows.length ? rows : null;
        });
      });
    },
    latestStamp: latestStamp
  };
})();
