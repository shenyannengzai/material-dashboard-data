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
  //
  // 2026-12-10 回调到 9 秒 + 重试降为 2 次：
  //   15s × 3 次 = 45s 单项 worst case，而 meta 与 snap 串行时合计接近 90s，
  //   用户看到的就是「打开非常慢」。改成 9s × 2 次 = 18s 上限，
  //   再久也不如一屏可用 + 后台重试更划算（数据是快照，重试可放在渲染之后）。
  var TIMEOUT_MS = 9000;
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
    // 2026-12-10：3 次 → 2 次。上限从 45s 降到 18s。
    // 首屏「先能用」比「一定拿全」重要：拿不到还有分文件兜底与本地种子，
    // 死等 45 秒只会让人以为页面坏了。
    var tries = 2;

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
    // meta.json 决定后面所有数据文件该取哪个版本（拼 ?v=<version>）。
    //
    // 2026-12-10 性能修正：不再用时间戳强刷。
    // 原来每次 `?_t=` + no-store，等于每次都强制回源，而国内到 GitHub Pages
    // 的回源实测 2.1~16.6 秒（202 字节的文件！）。首屏就卡在这一步。
    // 改成走浏览器/CDN 缓存（cache: default），meta 只有 202 字节，
    // 且我们本来就有版本号做一致性校验（见 loadBundle 里的 version 比对），
    // 读到旧版会被检测出来并自动重取一次，不会导致「更新了看不到」。
    metaPromise = fetchJSON(BASE + "meta.json", false).then(function (data) {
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
   * 当前页面该用哪个数据包。
   *
   * 2026-12-10 性能优化：主看板（project-summary 等）不需要 review / biweekly，
   * 而这两块占了整包 66%（710 KB）。构建时额外产出 snap-daily.js（约 640 KB），
   * 主看板改加载它，首屏少下传约 40%。
   *
   * 只有「新过审素材」和「双周」页面需要完整包 —— 用页面自己已有的标志判断，
   * 这两个标志在对应 html 里早就设好了（MR_PAGE / BW_PAGE），不额外引入新约定。
   * 取不到精简包时自动回落到完整 snap.js（下面的 onerror 分支）。
   */
  function bundleName() {
    if (window.MR_PAGE || window.BW_PAGE) return "snap.js";
    return "snap-daily.js";
  }

  /**
   * 合并数据包：一次请求拿全量，避免 5 个 JSON 各发一次。
   * 用 <script> 而非 fetch 读取，这样即使某天文件被换成 JSON 内容也不会解析失败，
   * 且不受 fetch 的 JSON 解析限制；失败时上面的分文件方式仍可兜底。
   *
   * 2026-12-10 性能修正：改成「meta 与 snap 并发」。
   * 原来必须等 meta.json 回来拿到 version 才敢请求 snap.js，
   * 两步串行 × 各自最多 3 次重试 × 15s 超时 —— 国内网络下首屏 worst case 接近 90 秒，
   * 表现就是「打开很慢、数据刷不出来」。
   * 现在：先用**上次记住的版本号**（localStorage）立刻发请求，
   * meta 并行去取；两边都回来后做一次版本比对，不一致才重取一次。
   */
  var VER_KEY = "wb_snapshot_ver_v1";

  function cachedVersion() {
    try { return localStorage.getItem(VER_KEY) || ""; } catch (e) { return ""; }
  }
  function rememberVersion(v) {
    try { if (v) localStorage.setItem(VER_KEY, String(v)); } catch (e) { /* 忽略 */ }
  }

  function loadBundle() {
    if (bundle) return Promise.resolve(bundle);
    if (bundlePromise) return bundlePromise;

    // 并发：snap 用已知版本号立刻发；meta 同时去拿最新版本。
    var knownVer = cachedVersion();
    var snapP = loadBundleAt(knownVer, false);
    var metaP = loadMeta();

    bundlePromise = Promise.all([snapP, metaP]).then(function (arr) {
      var data = arr[0];
      var info = arr[1];

      // meta 没取到：有数据就先用（宁可显示上一版，也不要空屏）
      if (!info) {
        if (data && data.version) rememberVersion(data.version);
        return data;
      }
      // snap 没取到：用 meta 的版本号再试一次
      if (!data) {
        return loadBundleAt(info.version, false);
      }
      // 版本比对：只有拿到的是旧版才重取（bust 参数逼 CDN 回源）
      if (data.version && String(data.version) !== String(info.version)) {
        return loadBundleAt(info.version, true);
      }
      rememberVersion(info.version);
      return data;
    }).then(function (data) {
      // 只在真的拿到数据时缓存。原先无条件缓存，一旦某次超时把 promise 钉成 null，
      // 之后所有 loadDaily/loadReview 都会立刻拿到 null，重试也没有意义 ——
      // 页面就永久停在种子数据上，得刷新才行。
      if (data) {
        bundle = data;
        if (data.version) rememberVersion(data.version);
      } else {
        bundlePromise = null;
      }
      return data;
    });
    return bundlePromise;
  }

  /** 取数据包；bust=true 时附加唯一参数，用于突破 CDN 缓存 */
  function loadBundleAt(version, bust, name) {
    name = name || bundleName();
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
      var url = BASE + name + "?v=" + encodeURIComponent(version);
      if (bust) url += "&_b=" + Date.now();
      el.src = url;
      // 重取前先清空，否则旧脚本刚赋的值会被误判成新结果
      if (bust) { try { window.__SNAPSHOT__ = null; } catch (e) { /* 忽略 */ } }
      el.onload = function () {
        var data = window.__SNAPSHOT__ || null;
        finish(data && data.version ? data : null);
      };
      el.onerror = function () {
        // 精简包还没部署 / 取不到时，回落到完整包，别让页面空着。
        // （新建 snap-daily.js 后第一次发布前会短暂出现这种情况）
        //
        // 注意：这里**不能**先 finish(null) 再串接回落。
        // finish() 内部调用 resolve()，promise 一旦 settle 就锁死了，
        // 后面 loadBundleAt(...).then(resolve) 只是空操作 ——
        // 结果就是「回落请求确实发出去了，但页面永远拿到 null」，
        // 表现为白屏或退回种子数据。改为等回落结果回来再 finish。
        if (name !== "snap.js") {
          if (el.parentNode) el.parentNode.removeChild(el);
          // 交棒给回落请求自己的超时控制，别让外层计时器在中途把结果钉成 null
          clearTimeout(timer);
          loadBundleAt(version, bust, "snap.js").then(finish);
          return;
        }
        finish(null);
      };
      document.head.appendChild(el);
    });
  }

  function pickBundle(field) {
    return loadBundle().then(function (data) {
      if (!data) return null;
      var map = data[field];
      if (!map || typeof map !== "object" || !Object.keys(map).length) {
        // 精简包（snap-daily.js）里没有 review / biweekly。
        // 万一有页面意外问起这两块，补一次完整包，别静默返回空。
        // 正常不会走到这里：需要这两块的页面都会带 MR_PAGE / BW_PAGE，直接取完整包。
        if (data.slim && (field === "review" || field === "biweekly")) {
          return loadBundleAt(data.version, false, "snap.js").then(function (full) {
            if (full) { bundle = full; }
            var m = full && full[field];
            return m && Object.keys(m).length ? m : null;
          });
        }
        return null;
      }
      return map;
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
    /**
     * 全量日耗 · 单曲/会员方向按 CID 聚合（非金币洞察 TOP10 用）。
     * 与 charts 一样独立成文件，避免塞进首屏精简包拖慢主看板。
     */
    loadFullDaily: function () {
      return loadFile("full-daily.json").then(function (d) {
        return d && d.dates ? d.dates : null;
      });
    },
    /**
     * 强制取完整包（含 review / biweekly / groupSigs）。
     *
     * 主看板走精简包 snap-daily.js 是为了首屏快，但精简包会覆盖本地记录，
     * 之后切到「取数逻辑修改器」要重算分组时，签名就没了。
     * GroupRecalc.ensureSigs 用这个方法按需补一次完整包 ——
     * 代价只在真要重算时付，不影响主看板首屏。
     */
    loadFullBundle: function () {
      if (bundle && !bundle.slim) return Promise.resolve(bundle);
      var ver = (bundle && bundle.version) || cachedVersion();
      return loadBundleAt(ver, false, "snap.js").then(function (full) {
        if (full) { bundle = full; rememberVersion(full.version); }
        return full;
      });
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
