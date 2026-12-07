/**
 * 访问审批面板（管理员）。
 *
 * 申请人提交 → 消息进入公共队列（ntfy.sh 主题）→ 本面板轮询展示
 * 管理员点「通过」→ ① 结论立即推进队列，申请人页面 5 秒内自动进入（不需要任何令牌）
 *                ② 再把 id 尽力写进 data 仓库的 access.json，做跨设备/清缓存后的持久化
 *                   （本机没配令牌时跳过，不影响 ① 生效）
 *
 * 之所以不让令牌成为审批的前置条件：
 *   GitHub 的 secret scanning 会自动撤销出现在公开仓库里的令牌，
 *   把令牌塞进静态站点会被判为泄露并失效；而队列通道本身已经能完成授权。
 *
 * 公开的 access.json 只存 id 与状态，姓名等个人信息留在本面板的 localStorage。
 */
(function () {
  var TOPIC = "qishui-dash-access-7f3k2m";
  var TOPIC_URL = "https://ntfy.sh/" + TOPIC;
  var REPO = "shenyannengzai/material-dashboard-data";
  var ACCESS_PATH = "data/access.json";
  var API = "https://api.github.com/repos/" + REPO + "/contents/" + ACCESS_PATH;

  var GRANT_KEY = "wb_access_grant_v1";
  var TOKEN_KEY = "wb_gh_token_v1";
  var ROSTER_KEY = "wb_access_roster_v1";
  var HANDLED_KEY = "wb_access_handled_v1";   // 已处理过的申请编号（通过/拒绝）

  var POLL_MS = 5000;
  var pollTimer = null;
  var accessCache = null;     // { sha, data }
  var pendingRequests = [];
  var busy = false;

  var el = {};

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function readLS(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function writeLS(key, obj) {
    try { localStorage.setItem(key, JSON.stringify(obj)); return true; }
    catch (e) { return false; }
  }

  function toast(msg, isError) {
    if (!el.toast) return;
    el.toast.textContent = msg;
    el.toast.hidden = false;
    el.toast.classList.toggle("error", Boolean(isError));
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.toast.hidden = true; }, 3200);
  }

  function status(text, isError) {
    if (!el.status) return;
    el.status.textContent = text;
    el.status.classList.toggle("sync-error", Boolean(isError));
  }

  function isAdmin() {
    var g = readLS(GRANT_KEY, null);
    return Boolean(g && g.role === "admin");
  }

  function getToken() {
    // 兼用别的入口存下的令牌，避免管理员在不同页面重复粘贴两次
    try {
      return localStorage.getItem(TOKEN_KEY)
        || localStorage.getItem("wb_publish_token_v1")
        || "";
    } catch (e) { return ""; }
  }

  /* ------------------------------------------------------- 管理员口令登录 */
  // 面板不再依赖看板门禁：本页自己校验口令，避免被访客申请表单盖住

  var ACCESS_REMOTE_API = "https://api.github.com/repos/" + REPO + "/contents/" + ACCESS_PATH;
  var ACCESS_REMOTE_FILE = "https://shenyannengzai.github.io/material-dashboard-data/" + ACCESS_PATH;

  function sha256Hex(text) {
    if (window.WBAccess && window.WBAccess.sha256Hex) return window.WBAccess.sha256Hex(text);
    if (!window.crypto || !window.crypto.subtle) return Promise.resolve("");
    var data = new TextEncoder().encode(String(text));
    return window.crypto.subtle.digest("SHA-256", data).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) {
        return ("00" + b.toString(16)).slice(-2);
      }).join("");
    });
  }

  function readJson(res) {
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  /** 取管理员口令哈希：GitHub API（无缓存）→ Pages → 站点自带 */
  function fetchAdminHash() {
    var bust = "?t=" + Date.now();
    return fetch(ACCESS_REMOTE_API + bust, { cache: "no-store" })
      .then(readJson)
      .then(function (file) {
        var data = JSON.parse(b64decodeUtf8(file.content || ""));
        if (data && data.admin) return data.admin;
        throw new Error("no admin");
      })
      .catch(function () {
        return fetch(ACCESS_REMOTE_FILE + bust, { cache: "no-store" })
          .then(readJson)
          .then(function (data) {
            if (data && data.admin) return data.admin;
            throw new Error("no admin");
          });
      })
      .catch(function () {
        return fetch("data/access.json" + bust, { cache: "no-store" })
          .then(readJson)
          .then(function (data) { return (data && data.admin) || ""; });
      });
  }

  function grantAdmin() {
    try {
      localStorage.setItem(GRANT_KEY, JSON.stringify({
        id: "ADMIN", name: "管理员", role: "admin", granted_at: new Date().toISOString()
      }));
    } catch (e) { /* 忽略 */ }
  }

  function showLoginGate() {
    el.gate.hidden = false;
    el.body.hidden = true;
    el.gate.innerHTML = '<div class="card-body">' +
      '<div class="empty-state" style="padding:32px 20px">' +
      '<strong>管理员登录</strong>' +
      '<span>输入管理员口令，进入审批面板</span>' +
      '<div style="margin-top:16px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
      '<input id="adminPwd" class="input" type="password" placeholder="管理员口令" autocomplete="current-password" ' +
      'style="max-width:240px">' +
      '<button id="adminPwdBtn" class="btn btn-primary" type="button">进入审批面板</button>' +
      '</div>' +
      '<div id="adminPwdErr" class="share-note" style="margin-top:10px;color:#dc2626" hidden></div>' +
      '</div></div>';

    var pwdEl = el.gate.querySelector("#adminPwd");
    var btn = el.gate.querySelector("#adminPwdBtn");
    var errEl = el.gate.querySelector("#adminPwdErr");
    status("需要管理员登录", true);

    function submit() {
      var pwd = (pwdEl.value || "").trim();
      if (!pwd) { pwdEl.focus(); return; }
      btn.disabled = true;
      btn.textContent = "校验中…";
      errEl.hidden = true;
      Promise.all([fetchAdminHash(), sha256Hex(pwd)]).then(function (arr) {
        var hash = arr[0], mine = arr[1];
        btn.disabled = false;
        btn.textContent = "进入审批面板";
        if (!mine) {
          errEl.hidden = false;
          errEl.textContent = "当前环境不支持安全校验，请用 https 打开";
          return;
        }
        if (hash && hash === mine) {
          grantAdmin();
          startPanel();
          toast("已进入审批面板");
          return;
        }
        errEl.hidden = false;
        errEl.textContent = hash ? "口令不正确" : "暂时读不到授权配置，请稍后重试";
        pwdEl.select();
      }).catch(function () {
        btn.disabled = false;
        btn.textContent = "进入审批面板";
        errEl.hidden = false;
        errEl.textContent = "暂时读不到授权配置，请稍后重试";
      });
    }

    btn.addEventListener("click", submit);
    pwdEl.addEventListener("keydown", function (e) { if (e.key === "Enter") submit(); });
    setTimeout(function () { pwdEl.focus(); }, 80);
  }

  /** 未配凭证时的提示：说明审批已可用，只是名单不落盘 */
  function updateHint() {
    var need = !getToken();
    if (need && !el.hint) {
      var bar = document.createElement("div");
      bar.style.cssText = "margin:0 0 14px;padding:10px 14px;border-radius:10px;background:#eef7ee;" +
        "color:#2f6b33;font-size:13px;line-height:1.6;border:1px solid #cfe8d0";
      bar.innerHTML = "审批可以直接点「通过」——结果会即时通知申请人，5 秒内自动进入，无需填写任何凭证。" +
        "<br><span style=\"color:#7a7a7a\">当前未配置发布凭证，授权记录只保存在本机；" +
        "换设备或清缓存后，「已授权」列表可能不完整。</span>";
      el.body.insertBefore(bar, el.body.firstChild);
      el.hint = bar;
    }
    if (!need && el.hint) { el.hint.remove(); el.hint = null; }
  }

  /* ------------------------------------------------------------ GitHub 读写 */

  function ghHeaders(token) {
    return {
      "Authorization": "Bearer " + token,
      "Accept": "application/vnd.github+json"
    };
  }

  function b64decodeUtf8(b64) {
    var bin = atob(String(b64).replace(/\s/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  }

  function b64encodeUtf8(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = "";
    var CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(bin);
  }

  function loadAccess(force) {
    var token = getToken();
    if (!token) return Promise.reject(new Error("缺少发布凭证"));
    if (accessCache && !force) return Promise.resolve(accessCache);
    return fetch(API + "?ref=main&t=" + Date.now(), { headers: ghHeaders(token), cache: "no-store" })
      .then(function (res) {
        if (res.status === 401) throw new Error("凭证无效或已过期");
        if (res.status === 404) throw new Error("找不到 access.json");
        if (!res.ok) throw new Error("读取失败（HTTP " + res.status + "）");
        return res.json();
      })
      .then(function (file) {
        var data = JSON.parse(b64decodeUtf8(file.content || ""));
        if (!Array.isArray(data.entries)) data.entries = [];
        accessCache = { sha: file.sha, data: data };
        return accessCache;
      });
  }

  /** 只读取远端名单、**不需要令牌**的公开路径（与访客门禁同一套兜底顺序）。
   *  用来在没配令牌时也能把已授权名单显示出来，避免面板一片空白。 */
  var PUBLIC_API = "https://api.github.com/repos/" + REPO + "/contents/" + ACCESS_PATH;
  var PUBLIC_FILE = "https://shenyannengzai.github.io/material-dashboard-data/" + ACCESS_PATH;

  function loadAccessPublic() {
    if (accessCache && accessCache.public) return Promise.resolve(accessCache);
    var bust = "?t=" + Date.now();
    return fetch(PUBLIC_API + "?ref=main&" + bust.slice(1), { cache: "no-store" })
      .then(readJson)
      .then(function (file) {
        var data = JSON.parse(b64decodeUtf8(file.content || ""));
        if (!Array.isArray(data.entries)) data.entries = [];
        accessCache = { sha: file.sha, data: data, public: true };
        return accessCache;
      })
      .catch(function () {
        return fetch(PUBLIC_FILE + bust, { cache: "no-store" })
          .then(readJson)
          .then(function (data) {
            var safe = data && Array.isArray(data.entries) ? data : { entries: [] };
            accessCache = { sha: null, data: safe, public: true };
            return accessCache;
          });
      });
  }

  function writeAccess(mutator, message) {
    var token = getToken();
    return loadAccess(false).then(function (cache) {
      mutator(cache.data);
      cache.data.updated_at = new Date().toISOString().slice(0, 19).replace("T", " ");
      var payload = JSON.stringify(cache.data, null, 2);
      return fetch(API, {
        method: "PUT",
        headers: Object.assign({ "Content-Type": "application/json" }, ghHeaders(token)),
        body: JSON.stringify({
          message: message,
          content: b64encodeUtf8(payload),
          sha: cache.sha,
          branch: "main"
        })
      });
    }).then(function (res) {
      if (!res.ok) throw new Error("提交失败（HTTP " + res.status + "）");
      accessCache = null;
      return loadAccess(true);
    });
  }

  /** 把审批结果推送到队列，申请人页面几秒内即可收到 */
  function notifyApplicant(id, granted) {
    return fetch(TOPIC_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({
        kind: granted ? "access_granted" : "access_denied",
        id: id,
        at: new Date().toISOString()
      })
    }).then(function (res) { return res.ok; }).catch(function () { return false; });
  }

  /** 把结论写进远端名单（持久化）。没配令牌时直接跳过——审批本身已经靠队列生效了。 */
  function persistDecision(id, granted) {
    if (!getToken()) return Promise.resolve({ skipped: true });
    var now = new Date().toISOString().slice(0, 19).replace("T", " ");
    return writeAccess(function (data) {
      var hit = null;
      data.entries.forEach(function (e) { if (e.id === id) hit = e; });
      if (hit) { hit.active = granted; hit.approved_at = now; }
      else data.entries.push({ id: id, active: granted, approved_at: now });
    }, (granted ? "通过访问申请 " : "拒绝访问申请 ") + id)
      .then(function () { return { ok: true }; });
  }

  /* ------------------------------------------------------------ 申请队列 */

  function fetchRequests() {
    return fetch(TOPIC_URL + "/json?poll=1&since=all", { cache: "no-store" })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.text();
      })
      .then(function (text) {
        var out = [];
        String(text || "").split("\n").forEach(function (line) {
          line = line.trim();
          if (!line) return;
          var obj;
          try { obj = JSON.parse(line); } catch (e) { return; }
          if (!obj || obj.event !== "message" || !obj.message) return;
          var payload;
          try { payload = JSON.parse(obj.message); } catch (e) { return; }
          if (!payload || payload.kind !== "access_request" || !payload.id) return;
          out.push({
            id: String(payload.id).toUpperCase(),
            name: payload.name || "",
            org: payload.org || "",
            purpose: payload.purpose || "",
            at: payload.at || "",
            ts: obj.time || 0
          });
        });
        // 同一编号多次提交只留最新一条
        var byId = {};
        out.forEach(function (r) {
          if (!byId[r.id] || r.ts > byId[r.id].ts) byId[r.id] = r;
        });
        return Object.keys(byId).map(function (k) { return byId[k]; })
          .sort(function (a, b) { return b.ts - a.ts; });
      });
  }

  /* ------------------------------------------------------------ 渲染 */

  function fmtTime(v) {
    if (!v) return "—";
    var d = new Date(v);
    if (isNaN(d.getTime())) return String(v);
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    return (d.getMonth() + 1) + "/" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function renderPending(entries) {
    var handled = {};
    (entries || []).forEach(function (e) { handled[e.id] = e; });

    var handledLocal = readHandled();
    var list = pendingRequests.filter(function (r) {
      if (handled[r.id]) return false;          // 已在授权名单里
      if (handledLocal[r.id]) return false;      // 已通过/已拒绝（含后来被撤销的）
      return true;
    });
    if (el.pendingCount) el.pendingCount.textContent = list.length + " 条";

    if (!list.length) {
      el.pendingList.innerHTML = '<div class="empty-state" style="padding:36px 20px"><strong>暂无待审批申请</strong>把看板链接发给别人后，对方提交的申请会出现在这里</div>';
      return;
    }

    el.pendingList.innerHTML = '<div class="table-wrap"><table class="data-table">' +
      '<thead><tr><th>申请人</th><th>单位 / 部门</th><th>目的</th><th>申请编号</th><th>时间</th><th class="op-cell">操作</th></tr></thead><tbody>' +
      list.map(function (r) {
        return '<tr>' +
          '<td class="key-cell">' + esc(r.name || "未填写") + '</td>' +
          '<td>' + esc(r.org || "—") + '</td>' +
          '<td>' + esc(r.purpose || "—") + '</td>' +
          '<td><code style="font-size:12px">' + esc(r.id) + '</code></td>' +
          '<td>' + esc(fmtTime(r.at)) + '</td>' +
          '<td class="op-cell"><span class="rule-op-actions">' +
          '<button class="btn btn-primary btn-sm ac-approve" type="button" data-id="' + esc(r.id) + '">通过</button>' +
          '<button class="rule-delete-btn ac-reject" type="button" data-id="' + esc(r.id) + '">拒绝</button>' +
          '</span></td></tr>';
      }).join("") + '</tbody></table></div>';
  }

  function renderApproved(entries) {
    var roster = readLS(ROSTER_KEY, {});
    var activeList = (entries || []).filter(function (e) { return e.active !== false; });
    if (el.approvedCount) el.approvedCount.textContent = activeList.length + " 人";

    if (!activeList.length) {
      el.approvedList.innerHTML = '<div class="empty-state" style="padding:36px 20px"><strong>还没有授权任何人</strong>审批通过的访客会显示在这里</div>';
      return;
    }

    el.approvedList.innerHTML = '<div class="table-wrap"><table class="data-table">' +
      '<thead><tr><th>申请人</th><th>单位 / 部门</th><th>申请编号</th><th>通过时间</th><th class="op-cell">操作</th></tr></thead><tbody>' +
      activeList.map(function (e) {
        var info = roster[e.id] || {};
        // 名册只存本机：换浏览器/清理缓存后姓名会丢失，此时提示去队列里找
        var nameCell = info.name
          ? '<td class="key-cell">' + esc(info.name) + '</td>'
          : '<td class="key-cell" style="color:var(--muted)">未记录</td>';
        return '<tr>' +
          nameCell +
          '<td>' + esc(info.org || "—") + '</td>' +
          '<td><code style="font-size:12px">' + esc(e.id) + '</code></td>' +
          '<td>' + esc(fmtTime(e.approved_at)) + '</td>' +
          '<td class="op-cell"><button class="rule-delete-btn ac-revoke" type="button" data-id="' + esc(e.id) + '">撤销</button></td>' +
          '</tr>';
      }).join("") + '</tbody></table></div>';
  }

  var BASE_TITLE = "";

  function setTitleCount(n) {
    if (!BASE_TITLE) BASE_TITLE = document.title.replace(/^\(\d+\)\s*/, "");
    document.title = (n > 0 ? "(" + n + ") " : "") + BASE_TITLE;
  }

  function refresh() {
    if (!isAdmin()) return Promise.resolve();
    updateHint();

    // 申请队列与凭证无关：即使还没配令牌，也要能看到谁在申请
    var reqPromise = fetchRequests().catch(function () { return pendingRequests; });

    if (!getToken()) {
      // 无凭证：名单走公开读取（与访客门禁同一套兜底），审批仍然可用
      return Promise.all([
        reqPromise,
        loadAccessPublic().catch(function () { return accessCache; })
      ]).then(function (arr) {
        pendingRequests = arr[0] || [];
        var cache = arr[1] || accessCache;
        var entries = currentEntries(cache ? cache.data.entries : []);
        syncRosterFromQueue();
        renderPending(entries);
        renderApproved(entries);
        var open = openCount(entries);
        setTitleCount(open);
        status("待审批 " + open + " 条 · 无需凭证即可审批", false);
      });
    }

    return Promise.all([
      reqPromise,
      loadAccess(true).catch(function (e) {
        status(e.message || "读取授权名单失败", true);
        return accessCache;
      })
    ]).then(function (arr) {
      pendingRequests = arr[0] || [];
      var cache = arr[1] || accessCache;
      var entries = currentEntries(cache ? cache.data.entries : []);
      syncRosterFromQueue();
      renderPending(entries);
      renderApproved(entries);
      var open = openCount(entries);
      setTitleCount(open);
      status("已连接 · 待审批 " + open + " 条", false);
    });
  }

  /* ------------------------------------------------------------ 操作 */

  function readHandled() {
    var map = readLS(HANDLED_KEY, {});
    return map && typeof map === "object" ? map : {};
  }

  /** 本机记录的审批结论（id → { active, at }）。
   *  没配凭证时远端名单写不进去，靠它让面板立刻反映「已通过/已撤销」，
   *  同时作为远端名单的本地增量，避免授权在面板上「消失」。 */
  var DECISION_KEY = "wb_access_decisions_v1";

  function rememberDecision(id, active) {
    var map = readLS(DECISION_KEY, {});
    map[id] = { active: active, at: new Date().toISOString() };
    var keys = Object.keys(map);
    if (keys.length > 300) {
      keys.sort(function (a, b) { return (map[a].at || "").localeCompare(map[b].at || ""); });
      keys.slice(0, keys.length - 300).forEach(function (k) { delete map[k]; });
    }
    writeLS(DECISION_KEY, map);
  }

  /** 远端名单 + 本机结论合并后的条目，本地结论优先（更晚发生） */
  function currentEntries(remoteEntries) {
    var remote = remoteEntries;
    if (!remote) {
      remote = (accessCache && accessCache.data && accessCache.data.entries) || [];
    }
    var local = readLS(DECISION_KEY, {});
    var byId = {};
    remote.forEach(function (e) {
      if (!e || !e.id) return;
      byId[e.id] = { id: e.id, active: e.active !== false, approved_at: e.approved_at };
    });
    Object.keys(local).forEach(function (id) {
      var d = local[id];
      if (!d) return;
      var prev = byId[id] || { id: id };
      byId[id] = {
        id: id,
        active: d.active !== false,
        approved_at: d.approved_at || prev.approved_at || d.at
      };
    });
    return Object.keys(byId).map(function (k) { return byId[k]; });
  }

  /** 待审批条数：队列里有、但既没进名单也没被本机处理过的 */
  function openCount(entries) {
    var handled = readHandled();
    var ids = {};
    (entries || []).forEach(function (e) { ids[e.id] = true; });
    return (pendingRequests || []).filter(function (r) {
      return !ids[r.id] && !handled[r.id];
    }).length;
  }

  function markHandled(id, action) {
    var map = readHandled();
    map[id] = { action: action, at: new Date().toISOString() };
    // 只保留最近 300 条，避免无限增长
    var keys = Object.keys(map);
    if (keys.length > 300) {
      keys.sort(function (a, b) { return (map[a].at || "").localeCompare(map[b].at || ""); });
      keys.slice(0, keys.length - 300).forEach(function (k) { delete map[k]; });
    }
    writeLS(HANDLED_KEY, map);
  }

  /** 用队列里的申请信息补齐名册（换设备后仍能显示姓名） */
  function syncRosterFromQueue() {
    var roster = readLS(ROSTER_KEY, {});
    var changed = false;
    (pendingRequests || []).forEach(function (r) {
      var cur = roster[r.id];
      if (!cur || !cur.name) {
        roster[r.id] = { name: r.name, org: r.org, purpose: r.purpose };
        changed = true;
      }
    });
    if (changed) writeLS(ROSTER_KEY, roster);
  }

  function rememberRoster(id, info) {
    var roster = readLS(ROSTER_KEY, {});
    roster[id] = Object.assign(roster[id] || {}, info);
    writeLS(ROSTER_KEY, roster);
  }

  function findRequest(id) {
    for (var i = 0; i < pendingRequests.length; i++) {
      if (pendingRequests[i].id === id) return pendingRequests[i];
    }
    return null;
  }

  function approve(id) {
    if (busy) return;
    var req = findRequest(id);
    busy = true;
    status("正在通过 " + id + " …", false);

    // ① 队列优先：这一步不需要任何令牌，申请人几秒内就能进
    notifyApplicant(id, true).then(function (sent) {
      rememberDecision(id, true);
      if (req) rememberRoster(id, { name: req.name, org: req.org, purpose: req.purpose });
      markHandled(id, "granted");
      renderPending(currentEntries());
      renderApproved(currentEntries());
      setTitleCount(openCount(currentEntries()));

      if (!sent) {
        // 队列没推上去就等于没授权，必须明说
        busy = false;
        status("通过失败：审批通知未送达", true);
        toast("通知没发出去，请重试（申请人还没收到授权）", true);
        return;
      }

      toast("已通过 " + id + "，对方约 5 秒后自动进入");

      // ② 再尽力写远端名单（跨设备/清缓存后仍有效）。失败不影响已生效的授权。
      persistDecision(id, true).then(function (r) {
        busy = false;
        if (r && r.skipped) {
          status("已授权 " + id + " · 本机未配凭证，名单未落盘", false);
        } else {
          status("已授权 " + id, false);
          refresh();
        }
      }).catch(function (e) {
        busy = false;
        status("已授权 " + id + "（名单落盘失败：" + (e.message || e) + "）", true);
        toast("授权已生效，但名单没写进仓库：" + (e.message || e), true);
      });
    });
  }

  function reject(id) {
    if (busy) return;
    if (!window.confirm("确认拒绝 " + id + " 的申请？对方会看到「申请未通过」。")) return;
    busy = true;
    status("正在拒绝 " + id + " …", false);

    notifyApplicant(id, false).then(function (sent) {
      rememberDecision(id, false);
      markHandled(id, "denied");
      renderPending(currentEntries());
      renderApproved(currentEntries());
      setTitleCount(openCount(currentEntries()));

      if (!sent) {
        busy = false;
        status("拒绝失败：审批通知未送达", true);
        toast("通知没发出去，请重试", true);
        return;
      }
      toast("已拒绝 " + id);

      persistDecision(id, false).then(function () {
        busy = false;
        refresh();
      }).catch(function (e) {
        busy = false;
        status("已拒绝 " + id + "（名单落盘失败：" + (e.message || e) + "）", true);
      });
    });
  }

  function revoke(id) {
    if (busy) return;
    if (!window.confirm("确认撤销 " + id + " 的访问权限？对方下次打开需要重新申请。")) return;
    busy = true;

    // 本机先记下撤销，切页即可生效；远端名单如果写不了，至少通知已经发出
    rememberDecision(id, false);
    notifyApplicant(id, false).then(function () {
      renderApproved(currentEntries());
      persistDecision(id, false).then(function (r) {
        busy = false;
        toast(r && r.skipped ? "已撤销 " + id + "（本机尚未配凭证，仅本机生效）" : "已撤销 " + id);
        refresh();
      }).catch(function (e) {
        busy = false;
        status("操作失败：" + (e.message || e), true);
        toast("撤销失败：" + (e.message || e), true);
      });
    });
  }

  /* ------------------------------------------------------------ 凭证弹窗 */

  function openToken() {
    if (!el.tokenModal) return;
    el.tokenModal.hidden = false;
    el.tokenInput.value = getToken();
    el.tokenResult.hidden = true;
    setTimeout(function () { el.tokenInput.focus(); }, 40);
  }

  function saveToken() {
    var token = (el.tokenInput.value || "").trim();
    if (!token) {
      // 允许清空：清掉即回到「只靠队列审批」的模式
      try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* 忽略 */ }
      accessCache = null;
      el.tokenModal.hidden = true;
      toast("已清除凭证，审批仍可正常使用");
      refresh();
      return;
    }
    try { localStorage.setItem(TOKEN_KEY, token); } catch (e) { /* 忽略 */ }
    accessCache = null;
    el.tokenResult.hidden = false;
    el.tokenResult.textContent = "正在校验…";
    loadAccess(true).then(function () {
      el.tokenResult.textContent = "✅ 凭证可用，已保存";
      el.tokenModal.hidden = true;
      toast("名单落盘已启用");
      refresh();
    }).catch(function (e) {
      el.tokenResult.textContent = "❌ " + (e.message || e);
    });
  }

  /* ------------------------------------------------------------ 启动 */

  function bind() {
    el.pendingList.addEventListener("click", function (ev) {
      var t = ev.target.closest ? ev.target.closest("button") : null;
      if (!t) return;
      var id = t.getAttribute("data-id");
      if (t.classList.contains("ac-approve")) approve(id);
      else if (t.classList.contains("ac-reject")) reject(id);
    });
    el.approvedList.addEventListener("click", function (ev) {
      var t = ev.target.closest ? ev.target.closest("button") : null;
      if (!t) return;
      if (t.classList.contains("ac-revoke")) revoke(t.getAttribute("data-id"));
    });
    el.refreshBtn.addEventListener("click", function () { refresh(); toast("已刷新"); });

    el.clearBtn.addEventListener("click", function () {
      if (!pendingRequests.length) { toast("列表已经是空的"); return; }
      if (!window.confirm("把当前 " + pendingRequests.length + " 条待审批标记为已处理？\n（只清理面板显示，不会通过任何人的申请）")) return;
      var map = readHandled();
      var now = new Date().toISOString();
      pendingRequests.forEach(function (r) { map[r.id] = { action: "cleared", at: now }; });
      // 只保留最近 300 条
      var keys = Object.keys(map);
      if (keys.length > 300) {
        keys.sort(function (a, b) { return (map[a].at || "").localeCompare(map[b].at || ""); });
        keys.slice(0, keys.length - 300).forEach(function (k) { delete map[k]; });
      }
      writeLS(HANDLED_KEY, map);
      refresh();
      toast("已清理面板列表");
    });
    el.tokenBtn.addEventListener("click", openToken);
    el.tokenSave.addEventListener("click", saveToken);
    Array.prototype.forEach.call(document.querySelectorAll("[data-close-token]"), function (b) {
      b.addEventListener("click", function () { el.tokenModal.hidden = true; });
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && el.tokenModal && !el.tokenModal.hidden) el.tokenModal.hidden = true;
    });
  }

  function startPanel() {
    el.gate.hidden = true;
    el.body.hidden = false;
    if (el.foot) el.foot.textContent = "管理员：" + ((readLS(GRANT_KEY, {}) || {}).name || "管理员");
    updateHint();
    refresh();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (document.hidden) return;   // 页面不可见时不拉取，省配额
      refresh();
    }, POLL_MS);
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && isAdmin() && el.body && !el.body.hidden) refresh();
  });

  function init() {
    el.status = document.getElementById("adminStatus");
    el.gate = document.getElementById("adminGate");
    el.gateTitle = document.getElementById("adminGateTitle");
    el.gateDesc = document.getElementById("adminGateDesc");
    el.body = document.getElementById("adminBody");
    el.pendingList = document.getElementById("pendingList");
    el.pendingCount = document.getElementById("pendingCount");
    el.approvedList = document.getElementById("approvedList");
    el.approvedCount = document.getElementById("approvedCount");
    el.refreshBtn = document.getElementById("refreshBtn");
    el.clearBtn = document.getElementById("clearBtn");
    el.tokenBtn = document.getElementById("tokenBtn");
    el.tokenModal = document.getElementById("tokenModal");
    el.tokenInput = document.getElementById("tokenInput");
    el.tokenResult = document.getElementById("tokenResult");
    el.tokenSave = document.getElementById("tokenSave");
    el.foot = document.getElementById("adminFoot");
    el.toast = document.getElementById("toast");

    bind();

    if (!isAdmin()) {
      showLoginGate();
      return;
    }

    startPanel();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
