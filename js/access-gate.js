/**
 * 看板访问授权。
 *
 * 流程：
 *   1. 未授权访问 → 全屏门禁，要求填写姓名 / 单位 / 查看目的
 *   2. 提交后申请自动送到管理员的审批面板（公共消息队列），无需人工转发
 *   3. 管理员在「访问审批」面板点通过 → 写入授权名单
 *   4. 本页监听到通过消息即自动进入；之后靠本机授权记录免审批
 *   5. 管理员可用「管理员登录」+ 口令直接进入
 *
 * 说明：这是页面级门禁，用于挡住随手打开链接的人。
 * 底层 JSON 数据文件本身是公开静态资源，无法在纯静态站点上做真正的内容加密。
 */
(function () {
  /* ---------- 全局放行开关（2026-12-10 按用户要求关闭权限门）----------
   *
   * 背景：线上 access.json 的 entries 是空名单，导致所有访客打开分享链接都停在
   * 「申请查看权限」页——而门禁是靠 CSS 隐藏 <body> 全部内容的
   * （html.access-checking body > *:not(#accessGate) { visibility:hidden }）。
   * 用户看到的「没有 sky」「双周数据不对」其实是**根本没进入看板**，
   * 页面被整块藏起来了，并不是数据或规则有问题。
   *
   * 用户选择：彻底关掉权限门——打开链接即可直接看，不再需要填表申请。
   * 实现：默认 GATE_MODE = "off" 时直接解锁并返回，不加载名单、不显门禁。
   * 想恢复审批制时把 GATE_MODE 改回 "on"（或给 <html> 加 data-access-gate="on"），
   * 原有申请/审批/名单核对代码全部保留，未删除任何逻辑。
   */
  var GATE_MODE = "off";
  try {
    var __gateAttr = document.documentElement.getAttribute("data-access-gate");
    if (__gateAttr) GATE_MODE = __gateAttr;
  } catch (e) { /* 忽略 */ }
  var GATE_OFF = GATE_MODE === "off";

  /** 本机预览识别：WorkBuddy 应用卡在本机以本地地址打开看板。
   *  本机即管理员，免走门禁申请；线上分享链接（其他域名）仍保持原授权流程。
   *  判定依据：file:// 协议，或 hostname 为 localhost / 127.0.0.1 / ::1。 */
  function isLocalPreview() {
    try {
      var loc = window.location;
      if (loc.protocol === "file:") return true;
      var h = String(loc.hostname || "").toLowerCase();
      return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
    } catch (e) { return false; }
  }
  var LOCAL_ADMIN = isLocalPreview();

  /* 只在「确实没有本机授权」时才锁页面。
   *
   * 原先无条件先加 access-checking，导致每次切换看板都要：
   *   整页隐藏 → 异步查授权（可能几百毫秒到数秒）→ 解锁重绘
   * 表现出来就是「跳一下 / 闪白 / 导航高亮慢半拍」。
   *
   * 已经授权过的访客（绝大多数跳转都属于这种）本机有 grant 记录，
   * 直接放行渲染，授权名单校验在后台静默进行，失败也只在必要时才拦。
   */
  var SKIP_LOCK = window.WB_SKIP_ACCESS_GATE || LOCAL_ADMIN || GATE_OFF;
  if (!SKIP_LOCK) {
    try {
      var __g = localStorage.getItem("wb_access_grant_v1");
      var __grant = __g ? JSON.parse(__g) : null;
      // 有本地授权记录（且带 id）就不锁，避免跳页闪烁
      SKIP_LOCK = !!(__grant && __grant.id);
      // 管理员持久标记也算已授权：grant 可能被名单核对清掉，
      // 只剩标记时不锁页面，否则管理员每次都要看一帧门禁。
      if (!SKIP_LOCK) {
        var __a = localStorage.getItem("wb_admin_verified_v1");
        var __am = __a ? JSON.parse(__a) : null;
        SKIP_LOCK = !!(__am && __am.verified);
      }
    } catch (e) { SKIP_LOCK = false; }
  }
  if (SKIP_LOCK) {
    // 不隐藏页面：内容立即可见，门禁检查完成后如判定无权再遮起来
    try { document.documentElement.classList.add("access-verified"); } catch (e) { /* 忽略 */ }
    // 权限门关闭时无条件视为已授权，页面内容立即可见
    if (GATE_OFF) {
      try { document.documentElement.classList.add("access-granted"); } catch (e) { /* 忽略 */ }
    }
    // 已有本地授权就直接标记为已授权：CSS 里 access-checking 才会隐藏内容，
    // 提前打上 access-granted 可确保跳页过程中不出现「隐藏一帧再显示」的白闪。
    try {
      var __g0 = localStorage.getItem(GRANT_KEY) || localStorage.getItem("wb_admin_verified_v1");
      if (__g0) document.documentElement.classList.add("access-granted");
    } catch (e) { /* 忽略 */ }
  } else {
    try { document.documentElement.classList.add("access-checking"); } catch (e) { /* 忽略 */ }
  }

  var ACCESS_FILE = "data/access.json";
  // 授权名单：优先 GitHub API（无 CDN 缓存），失败回落 Pages 静态地址，最后用站点自带文件
  var REMOTE_API = "https://api.github.com/repos/shenyannengzai/material-dashboard-data/contents/access.json";
  var REMOTE_FILE = "https://shenyannengzai.github.io/material-dashboard-data/data/access.json";

  // 申请队列：申请人提交、管理员面板读取、管理员审批后回写通知
  var TOPIC = "qishui-dash-access-7f3k2m";
  var TOPIC_URL = "https://ntfy.sh/" + TOPIC;

  var GRANT_KEY = "wb_access_grant_v1";
  var PENDING_KEY = "wb_access_pending_v1";
  /* 管理员身份持久标记。
   *
   * 为什么需要单独一个 key：
   * grant 是「本次访问授权」，会被后台名单核对清除（verifySilently 查不到
   * 对应 id 就 clearKey(GRANT_KEY)）。管理员 id 恒为 "ADMIN"，
   * 而远端名单里只有审批通过的访客 id，永远查不到 "ADMIN"，
   * 于是管理员身份会被反复清掉 —— 表现就是「每次都要重新输一遍」。
   *
   * 管理员是这台机器的所有者，口令验过一次即可长期有效，
   * 与访客的授权生命周期本来就不同，所以单独存、且不被名单核对影响。
   */
  var ADMIN_KEY = "wb_admin_verified_v1";
  var POLL_MS = 5000;
  var API_EVERY = 6;          // 每 6 次轮询（约 30 秒）核对一次名单，省 API 配额

  var gateEl = null;
  var pollTimer = null;
  var accessCache = null;
  var tick = 0;

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function readJSON(key) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function writeJSON(key, obj) {
    try { localStorage.setItem(key, JSON.stringify(obj)); return true; }
    catch (e) { return false; }
  }

  function clearKey(key) {
    try { localStorage.removeItem(key); } catch (e) { /* 忽略 */ }
  }

  /** 生成形如 AC-7K2M9Q 的申请编号，去掉易混字符 0/O/1/I */
  function newRequestId() {
    var chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    var out = "";
    var buf = new Uint8Array(6);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(buf);
      for (var i = 0; i < 6; i++) out += chars[buf[i] % chars.length];
    } else {
      for (var j = 0; j < 6; j++) out += chars[Math.floor(Math.random() * chars.length)];
    }
    return "AC-" + out;
  }

  function sha256Hex(text) {
    if (!window.crypto || !window.crypto.subtle) return Promise.resolve("");
    var data = new TextEncoder().encode(String(text));
    return window.crypto.subtle.digest("SHA-256", data).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) {
        return ("00" + b.toString(16)).slice(-2);
      }).join("");
    });
  }

  function fetchJson(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error("timeout")); }, timeoutMs || 8000);
      fetch(url, { cache: "no-store", mode: "cors" })
        .then(function (res) {
          clearTimeout(timer);
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.json();
        })
        .then(resolve, function (e) { clearTimeout(timer); reject(e); });
    });
  }

  function decodeBase64Utf8(b64) {
    var bin = atob(String(b64).replace(/\s/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var text = new TextDecoder("utf-8").decode(bytes);
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  }

  function fromGithubApi() {
    return fetchJson(REMOTE_API + "?t=" + Date.now(), 6000).then(function (res) {
      if (!res || !res.content) throw new Error("no content");
      var data = decodeBase64Utf8(res.content);
      if (!data || !Array.isArray(data.entries)) throw new Error("bad shape");
      return data;
    });
  }

  /** 读取授权名单。
   *  返回 { data, authoritative }：
   *    authoritative = true  表示读到了真正的远端名单，可以做「无权」判定；
   *    authoritative = false 表示只有站点自带的兜底文件（内容通常是空名单），
   *    此时绝不能据此否决已有授权，否则慢网下会把正常用户挡在外面。 */
  function fetchAccessDetail(force) {
    if (accessCache && !force) return Promise.resolve(accessCache);
    var bust = "?t=" + Date.now();
    return fromGithubApi()
      .then(function (data) {
        accessCache = { data: data, authoritative: true };
        return accessCache;
      })
      .catch(function () {
        return fetchJson(REMOTE_FILE + bust, 6000).then(function (data) {
          if (data && Array.isArray(data.entries)) return data;
          throw new Error("bad remote");
        }).then(function (data) {
          accessCache = { data: data, authoritative: true };
          return accessCache;
        });
      })
      .catch(function () {
        // 最后兜底：站点自带文件。它随发布固化，不代表当前授权状态，
        // 因此标记为「非权威」，只用于渲染，不用于否决。
        return fetchJson(ACCESS_FILE + bust, 6000).then(function (data) {
          var safe = data && Array.isArray(data.entries) ? data : { entries: [] };
          accessCache = { data: safe, authoritative: !!safe.authoritative };
          return accessCache;
        });
      });
  }

  /** 兼容旧调用：只要名单数据本身 */
  function fetchAccess(force) {
    return fetchAccessDetail(force).then(function (r) { return r.data; });
  }

  function findEntry(data, id) {
    var list = (data && data.entries) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) return list[i];
    }
    return null;
  }

  /** 读取队列里的审批结果（通过 / 拒绝） */
  function fetchDecision(id) {
    return fetch(TOPIC_URL + "/json?poll=1&since=all", { cache: "no-store" })
      .then(function (res) { return res.ok ? res.text() : ""; })
      .then(function (text) {
        var verdict = null;
        String(text || "").split("\n").forEach(function (line) {
          line = line.trim();
          if (!line) return;
          var obj;
          try { obj = JSON.parse(line); } catch (e) { return; }
          if (!obj || obj.event !== "message" || !obj.message) return;
          var p;
          try { p = JSON.parse(obj.message); } catch (e) { return; }
          if (!p || p.id !== id) return;
          if (p.kind === "access_granted") verdict = { ok: true, ts: obj.time || 0 };
          if (p.kind === "access_denied") verdict = { ok: false, ts: obj.time || 0 };
        });
        return verdict;
      })
      .catch(function () { return null; });
  }

  /** 把申请送到审批队列；失败自动重试，返回是否送达 */
  function publishOnce(payload) {
    return fetch(TOPIC_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(payload)
    }).then(function (res) { return res.ok; }).catch(function () { return false; });
  }

  function publishRequest(payload, tries) {
    var left = tries || 3;
    return publishOnce(payload).then(function (ok) {
      if (ok || left <= 1) return ok;
      return new Promise(function (resolve) {
        setTimeout(resolve, 900);
      }).then(function () { return publishRequest(payload, left - 1); });
    });
  }

  /* ---------------------------------------------------------------- 门禁 UI */

  function stopPolling() {
    if (!pollTimer) return;
    clearTimeout(pollTimer);
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function unlock(grant) {
    document.documentElement.classList.remove("access-checking");
    document.documentElement.classList.add("access-granted");
    if (gateEl && gateEl.parentNode) gateEl.parentNode.removeChild(gateEl);
    gateEl = null;
    stopPolling();
    if (grant) writeJSON(GRANT_KEY, grant);
    if (grant && grant.role === "admin") injectAdminEntry();
  }

  /** 后台静默校验：本机已授权的访客跳页时用它，
   *  正常情况什么都不做（页面一直可见）；只有确认被撤销才遮起来要求重新申请。 */
  function verifySilently(grant) {
    return fetchAccessDetail(true).then(function (res) {
      var data = res && res.data;
      var authoritative = res && res.authoritative;
      var entry = findEntry(data, grant.id);

      if (entry && entry.active !== false) {
        // 名单里明确有效：保持可见，必要时补上 admin 入口
        document.documentElement.classList.add("access-granted");
        if (grant.role === "admin") injectAdminEntry();
        return true;
      }

      // 名单里明确被停用：这才是真正的「已撤销」
      if (entry && entry.active === false) {
        clearKey(GRANT_KEY);
        lock();
        showForm("你的访问授权已被管理员撤销。如需继续查看，请重新提交申请。");
        return false;
      }

      // 名单里没有这个 id：
      //   权威名单（真读到远端）→ 确实无权，要求重新申请
      //   非权威兜底文件 → 不能作为否决依据，保持页面可见
      if (!authoritative) {
        document.documentElement.classList.add("access-granted");
        return true;
      }
      // 队列授权、但名单还没同步到：再问一次队列，别让已通过的人被踢回申请表单
      if (grant.viaQueue) {
        return fetchDecision(grant.id).then(function (verdict) {
          if (verdict && verdict.ok) {
            document.documentElement.classList.add("access-granted");
            return true;
          }
          clearKey(GRANT_KEY);
          lock();
          showForm("你的访问授权已被管理员撤销。如需继续查看，请重新提交申请。");
          return false;
        });
      }
      clearKey(GRANT_KEY);
      lock();
      showForm("本机没有有效的访问授权，请重新提交申请。");
      return false;
    }).catch(function () {
      // 网络波动不把人挡在外面：保留既有授权，页面照常显示
      return true;
    });
  }

  function lock() {
    document.documentElement.classList.remove("access-granted", "access-verified");
    document.documentElement.classList.add("access-checking");
  }

  /** 管理员进看板后，在侧边栏补一个「访问审批」入口 */
  function injectAdminEntry() {
    try {
      if (window.WB_NO_ADMIN_NAV) return;   // 审批面板自己不再重复注入
      if (document.getElementById("navAccessAdmin")) return;
      var host = document.querySelector(".sidebar-bottom .side-nav")
        || document.querySelector(".sidebar .side-nav");
      if (!host) return;
      var a = document.createElement("a");
      a.className = "side-link";
      a.id = "navAccessAdmin";
      a.href = "access-admin.html";
      a.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
        'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 3l7 4v5c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9z"/><path d="M9.5 12.5l1.8 1.8 3.4-3.6"/></svg>' +
        "访问审批";
      host.appendChild(a);
      markPendingCount(a);
    } catch (e) { /* 忽略 */ }
  }

  /** 侧边栏「访问审批」后面挂一个未处理申请数量的小红点 */
  function markPendingCount(a) {
    fetch(TOPIC_URL + "/json?poll=1&since=all", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.text() : ""; })
      .then(function (text) {
        var open = {};
        String(text || "").split("\n").forEach(function (line) {
          line = line.trim();
          if (!line) return;
          var obj;
          try { obj = JSON.parse(line); } catch (e) { return; }
          if (!obj || obj.event !== "message" || !obj.message) return;
          var p;
          try { p = JSON.parse(obj.message); } catch (e) { return; }
          if (!p || !p.id) return;
          if (p.kind === "access_request") open[p.id] = true;
          else if (p.kind === "access_granted" || p.kind === "access_denied") delete open[p.id];
        });
        var n = Object.keys(open).length;
        if (!n || !a.parentNode) return;
        var badge = document.createElement("span");
        badge.textContent = String(n);
        badge.style.cssText = "margin-left:auto;min-width:18px;height:18px;padding:0 5px;border-radius:9px;" +
          "background:#dc2626;color:#fff;font-size:11px;line-height:18px;text-align:center;font-weight:600";
        a.appendChild(badge);
      })
      .catch(function () { /* 忽略 */ });
  }

  function brandRow() {
    return '<div class="access-brand">' +
      '<img src="assets/qishui-logo.jpg?v=2" alt="" onerror="this.style.display=\'none\'">' +
      '<div><strong>汽水创意数据看板</strong><span>内部数据 · 需授权访问</span></div>' +
      '</div>';
  }

  function renderRequestForm() {
    return '<div class="access-card">' +
      brandRow() +
      '<h2>申请查看权限</h2>' +
      '<p class="access-desc">填写后提交，申请会直接送达管理员。审批通过后本页自动进入，之后无需再次申请。</p>' +
      '<div class="access-form">' +
      '<label><span>姓名 <b>*</b></span><input id="acName" type="text" maxlength="20" placeholder="请输入真实姓名" autocomplete="name"></label>' +
      '<label><span>单位 / 部门 <b>*</b></span><input id="acOrg" type="text" maxlength="30" placeholder="例如：市场部 / 星邦互动" autocomplete="organization"></label>' +
      '<label><span>查看目的 <b>*</b></span><input id="acPurpose" type="text" maxlength="50" placeholder="例如：查看每日素材投放数据"></label>' +
      '</div>' +
      '<div class="access-error" id="acFormErr" hidden></div>' +
      '<button id="acSubmit" class="access-btn" type="button">申请查看权限</button>' +
      '<div class="access-links"><a href="javascript:void(0)" id="acAdminLink">管理员登录</a></div>' +
      '</div>';
  }

  function renderWaiting(pending, delivered) {
    var html = '<div class="access-card">' +
      brandRow() +
      '<h2>' + (delivered ? "申请已提交" : "申请已生成，待送达") + '</h2>' +
      '<p class="access-desc">' + (delivered
        ? "申请已经送到管理员那边了。审批通过后本页会自动进入，不用刷新，也不用把任何编号转给别人。"
        : "网络原因没能自动送达管理员。请点下方「重新发送」再试一次；多次失败再联系管理员处理。") +
      '</p>' +
      '<div class="access-meta">' + esc(pending.name) + ' · ' + esc(pending.org) + '</div>';

    // 只有没送达时才需要人工转交，这时才显示申请编号
    if (!delivered) {
      html += '<div class="access-code">' + esc(pending.id) + '</div>' +
        '<button id="acCopy" class="access-btn access-btn-ghost" type="button">复制申请编号</button>';
    }

    html += '<div class="access-status" id="acStatus"><i></i>正在等待管理员审批…</div>' +
      '<div class="access-links">' +
      (delivered ? "" : '<a href="javascript:void(0)" id="acResend">重新发送</a>') +
      '<a href="javascript:void(0)" id="acRetry">重新检查</a>' +
      '<a href="javascript:void(0)" id="acAgain">重新填写</a>' +
      '<a href="javascript:void(0)" id="acAdminLink">管理员登录</a>' +
      '</div></div>';
    return html;
  }

  function renderDenied(pending) {
    return '<div class="access-card">' +
      brandRow() +
      '<h2>申请未通过</h2>' +
      '<p class="access-desc">管理员未通过你的访问申请（编号 ' + esc(pending.id) + '）。' +
      '如需继续查看，可以重新填写申请，或直接联系管理员。</p>' +
      '<button id="acAgain" class="access-btn" type="button">重新申请</button>' +
      '<div class="access-links"><a href="javascript:void(0)" id="acAdminLink">管理员登录</a></div>' +
      '</div>';
  }

  function renderAdmin() {
    return '<div class="access-card">' +
      brandRow() +
      '<h2>管理员登录</h2>' +
      '<p class="access-desc">输入管理员口令，直接进入看板，无需审批。</p>' +
      '<div class="access-form">' +
      '<label><span>管理员口令</span><input id="acPwd" type="password" placeholder="请输入口令" autocomplete="current-password"></label>' +
      '</div>' +
      '<div class="access-error" id="acPwdErr" hidden></div>' +
      '<button id="acPwdSubmit" class="access-btn" type="button">进入看板</button>' +
      '<div class="access-links"><a href="javascript:void(0)" id="acBack">返回申请</a></div>' +
      '</div>';
  }

  function mount(html) {
    if (!gateEl) {
      gateEl = document.createElement("div");
      gateEl.id = "accessGate";
      gateEl.className = "access-gate";
      document.body.appendChild(gateEl);
    }
    gateEl.innerHTML = html;
    gateEl.hidden = false;
    return gateEl;
  }

  function bindAdminLink(root) {
    var a = root.querySelector("#acAdminLink");
    if (a) a.addEventListener("click", showAdmin);
  }

  /* ---------------------------------------------------------------- 流程 */

  function showForm(notice) {
    lock();
    var root = mount(renderRequestForm());
    bindAdminLink(root);
    if (notice) {
      var desc = root.querySelector(".access-desc");
      if (desc) desc.textContent = notice;
    }
    var nameEl = root.querySelector("#acName");
    var orgEl = root.querySelector("#acOrg");
    var purposeEl = root.querySelector("#acPurpose");
    var errEl = root.querySelector("#acFormErr");
    var btn = root.querySelector("#acSubmit");

    function fail(msg, target) {
      errEl.hidden = false;
      errEl.textContent = msg;
      if (target) target.style.borderColor = "#dc2626";
    }

    btn.addEventListener("click", function () {
      var name = (nameEl.value || "").trim();
      var org = (orgEl.value || "").trim();
      var purpose = (purposeEl.value || "").trim();
      [nameEl, orgEl, purposeEl].forEach(function (i) { i.style.borderColor = ""; });
      errEl.hidden = true;

      if (!name) return fail("请填写姓名", nameEl);
      if (!org) return fail("请填写单位 / 部门", orgEl);
      if (!purpose) return fail("请填写查看目的", purposeEl);

      var pending = {
        id: newRequestId(),
        name: name,
        org: org,
        purpose: purpose,
        at: new Date().toISOString()
      };
      writeJSON(PENDING_KEY, pending);

      btn.disabled = true;
      btn.textContent = "正在提交…";

      publishRequest({
        kind: "access_request",
        id: pending.id,
        name: name,
        org: org,
        purpose: purpose,
        at: pending.at
      }).then(function (ok) {
        showWaiting(pending, ok);
      });
    });

    setTimeout(function () { if (nameEl) nameEl.focus(); }, 60);
  }

  function showWaiting(pending, delivered) {
    var root = mount(renderWaiting(pending, delivered));
    bindAdminLink(root);

    var copyBtn = root.querySelector("#acCopy");
    if (copyBtn) copyBtn.addEventListener("click", function () {
      var text = "看板访问申请\n申请编号：" + pending.id +
        "\n姓名：" + pending.name + "\n单位/部门：" + pending.org +
        (pending.purpose ? "\n目的：" + pending.purpose : "");
      var done = function () {
        copyBtn.textContent = "已复制";
        setTimeout(function () { copyBtn.textContent = "复制申请编号"; }, 2200);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text, done); });
      } else {
        fallbackCopy(text, done);
      }
    });

    var resend = root.querySelector("#acResend");
    if (resend) resend.addEventListener("click", function () {
      resend.textContent = "发送中…";
      publishRequest({
        kind: "access_request",
        id: pending.id,
        name: pending.name,
        org: pending.org,
        purpose: pending.purpose,
        at: pending.at
      }).then(function (ok) {
        if (ok) { showWaiting(pending, true); return; }
        resend.textContent = "重新发送";
        setWaitingStatus("还是没能送达，请稍后再试或直接联系管理员", true);
      });
    });

    root.querySelector("#acRetry").addEventListener("click", function () {
      setWaitingStatus("正在检查审批结果…", false);
      checkPending(pending, true);
    });
    root.querySelector("#acAgain").addEventListener("click", function () {
      clearKey(PENDING_KEY);
      showForm();
    });

    stopPolling();
    tick = 0;
    (function schedule() {
      var delay = tick < 12 ? POLL_MS : 12000;
      pollTimer = setTimeout(function () {
        tick++;
        checkPending(pending, false);
        schedule();
      }, delay);
    })();
    checkPending(pending, true);
  }

  function fallbackCopy(text, done) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); done(); } catch (e) { /* 忽略 */ }
    document.body.removeChild(ta);
  }

  function setWaitingStatus(text, isError) {
    if (!gateEl) return;
    var el = gateEl.querySelector("#acStatus");
    if (!el) return;
    el.textContent = text;
    el.className = "access-status" + (isError ? " is-error" : "");
  }

  function showDenied(pending) {
    clearKey(PENDING_KEY);
    var root = mount(renderDenied(pending));
    bindAdminLink(root);
    root.querySelector("#acAgain").addEventListener("click", function () { showForm(); });
  }

  /** 检查审批结果：先看队列通知（免费、即时），再定期核对名单 */
  function checkPending(pending, immediate) {
    if (!pending || !pending.id) return Promise.resolve(false);
    var id = pending.id;

    function accept() {
      clearKey(PENDING_KEY);
      unlock({
        id: id,
        name: pending.name,
        org: pending.org,
        role: "member",
        granted_at: new Date().toISOString(),
        // 打上队列授权的标记：管理员点「通过」时结论先走队列，
        // 远端名单可能还没来得及落盘。带这个标记的授权在后台核对时
        // 不能因为「名单里查不到」就被判成无权，否则跳一次页就被踢回申请表单。
        viaQueue: true
      });
      return true;
    }

    return fetchDecision(id).then(function (verdict) {
      if (verdict && verdict.ok) return accept();
      if (verdict && verdict.ok === false) { showDenied(pending); return true; }

      // 队列里没有结论时，按节奏核对名单（审批也可能来自命令行，不发通知）
      if (!immediate && tick % API_EVERY !== 0) return false;
      return fetchAccess(true).then(function (data) {
        var entry = findEntry(data, id);
        if (entry && entry.active !== false) return accept();
        if (entry && entry.active === false) { showDenied(pending); return true; }
        setWaitingStatus("正在等待管理员审批…", false);
        return false;
      }).catch(function () {
        setWaitingStatus("网络不稳定，正在重试…", false);
        return false;
      });
    });
  }

  function showAdmin() {
    var root = mount(renderAdmin());
    var pwdEl = root.querySelector("#acPwd");
    var errEl = root.querySelector("#acPwdErr");
    var btn = root.querySelector("#acPwdSubmit");

    root.querySelector("#acBack").addEventListener("click", function () {
      var pending = readJSON(PENDING_KEY);
      if (pending) showWaiting(pending, true); else showForm();
    });

    function submit() {
      var pwd = (pwdEl.value || "").trim();
      if (!pwd) { pwdEl.focus(); return; }
      btn.disabled = true;
      btn.textContent = "校验中…";
      Promise.all([fetchAccess(true), sha256Hex(pwd)]).then(function (arr) {
        var data = arr[0], hash = arr[1];
        btn.disabled = false;
        btn.textContent = "进入看板";
        if (hash && data && data.admin && hash === data.admin) {
          var at = new Date().toISOString();
          // 落一个持久标记：以后打开页面（含发新版本后重新加载）直接认管理员，
          // 不再走「远端名单核对 → 查不到 ADMIN → 清 grant」那条会被误清的链路。
          try { writeJSON(ADMIN_KEY, { verified: true, at: at }); } catch (e) { /* 忽略 */ }
          unlock({ id: "ADMIN", name: "管理员", role: "admin", granted_at: at });
          return;
        }
        errEl.hidden = false;
        errEl.textContent = hash ? "口令不正确" : "当前环境不支持安全校验，请用 https 访问";
        pwdEl.select();
      }).catch(function () {
        btn.disabled = false;
        btn.textContent = "进入看板";
        errEl.hidden = false;
        errEl.textContent = "暂时读不到授权配置，请稍后重试";
      });
    }

    btn.addEventListener("click", submit);
    pwdEl.addEventListener("keydown", function (e) { if (e.key === "Enter") submit(); });
    setTimeout(function () { pwdEl.focus(); }, 60);
  }

  /* ---------------------------------------------------------------- 启动 */

  // 供「访问审批」页复用：自建登录，不被访客申请表单盖住
  window.WBAccess = {
    sha256Hex: sha256Hex,
    setGrant: function (grant) { writeJSON(GRANT_KEY, grant); },
    getGrant: function () { return readJSON(GRANT_KEY); },
    clearGrant: function () { clearKey(GRANT_KEY); }
  };

  function start() {
    /* 权限门已关闭：直接放行。
     *
     * 这是 2026-12-10 用户明确要求的「彻底关掉权限门」。
     * 提前在此 return，连 access.json 都不去取——省掉一次请求，
     * 也不会出现「先隐藏再解锁」的那一帧闪烁。 */
    if (GATE_OFF) {
      document.documentElement.classList.remove("access-checking");
      document.documentElement.classList.add("access-verified", "access-granted");
      var gate = document.getElementById("accessGate");
      if (gate) gate.hidden = true;
      return;
    }

    // 审批面板自带登录入口，这里直接放行，避免整个面板被访客申请表单覆盖
    if (window.WB_SKIP_ACCESS_GATE) {
      document.documentElement.classList.remove("access-checking");
      document.documentElement.classList.add("access-granted");
      return;
    }

    // 本机预览即管理员：写入本机 admin 授权，解锁并注入管理入口，
    // 不做后台名单核对（本机 grant 不是远端名单签发的，核对会被误判为撤销）。
    if (LOCAL_ADMIN) {
      unlock({ id: "ADMIN", name: "本机管理员", role: "admin", granted_at: new Date().toISOString() });
      return;
    }

    // 管理员持久标记优先：验过口令就长期有效，不走访客的名单核对。
    // 这样发布新版本后重新打开页面，不需要再输一次口令。
    var adminMark = readJSON(ADMIN_KEY);
    if (adminMark && adminMark.verified) {
      var markGrant = {
        id: "ADMIN", name: "管理员", role: "admin",
        granted_at: adminMark.at || new Date().toISOString()
      };
      // 同步补回 grant：auto-publish / access-admin 等模块只认 GRANT_KEY，
      // 如果它被名单核对清过，这里补回来，管理员权限链路才不会断。
      try { writeJSON(GRANT_KEY, markGrant); } catch (e) { /* 忽略 */ }
      unlock(markGrant);
      return;
    }

    var grant = readJSON(GRANT_KEY);

    if (grant && grant.role === "admin") {
      // 管理员：直接可见，不闪；管理入口立即注入。
      // 顺手补上持久标记，避免下次被名单核对清掉 grant 后又要重输。
      try { writeJSON(ADMIN_KEY, { verified: true, at: grant.granted_at || new Date().toISOString() }); } catch (e) { /* 忽略 */ }
      unlock(grant);
      return;
    }

    if (grant && grant.id) {
      // 已授权访客：页面立即可见（跳页不闪），授权名单在后台静默核对。
      // 只有被撤销时才会在核对完成后遮起来要求重新申请。
      document.documentElement.classList.remove("access-checking");
      document.documentElement.classList.add("access-granted");
      if (gateEl) { gateEl.parentNode.removeChild(gateEl); gateEl = null; }
      verifySilently(grant);
      return;
    }

    // 从未授权：才需要全屏门禁
    lock();
    var pending = readJSON(PENDING_KEY);
    if (pending && pending.id) showWaiting(pending, true); else showForm();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
