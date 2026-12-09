/**
 * 取数逻辑修改器：查看、添加、修改、删除取数规则。
 *
 * 云端数据库已停用，规则改为「三层」结构（优先级由高到低）：
 *   1. 本机覆盖层（localStorage）——编辑器保存后立即对【本机所有看板页面】生效
 *   2. 远端 snap.js 的 rules —— 点「发布到分享链接」后对所有访问者生效
 *   3. 站点自带 data/rules.json —— 兜底
 *
 * 保存与规则引擎的解耦：编辑器只负责维护规则数组，重算由 RuleEngine.saveOverride 完成。
 */
(function () {
  var TOKEN_KEY = "wb_publish_token_v1";
  var TABLE = "data_rules"; // 云端恢复后才用
  var LOCAL_MODE = true;

  var rules = [];      // 当前生效规则
  var baseRules = [];  // 已发布版本
  var editingRuleId = null;
  var nextId = 1;
  var el = {};

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function status(text, isError) {
    if (!el.ruleStatus) return;
    el.ruleStatus.textContent = text;
    el.ruleStatus.classList.toggle("sync-error", Boolean(isError));
  }

  var toastTimer = null;
  function toast(message, isError) {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.hidden = false;
    el.toast.classList.toggle("error", Boolean(isError));
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.hidden = true; }, 3600);
  }

  // ------------------------------------------------------------ 规则读写

  /** 统一补齐 id 与排序值，保证编辑器增删改有稳定的主键 */
  function normalize(rows) {
    var list = (rows || []).map(function (r, i) {
      return {
        id: r.id != null ? Number(r.id) : i + 1,
        section: r.section || "未分组",
        key_text: r.key_text || "",
        value_text: r.value_text || "",
        note: r.note || "",
        sort_order: Number(r.sort_order) || (i + 1)
      };
    });
    var maxId = list.reduce(function (m, r) { return Math.max(m, r.id || 0); }, 0);
    nextId = maxId + 1;
    return list;
  }

  async function loadBase() {
    var rows = null;
    if (window.Snapshot && typeof window.Snapshot.loadRules === "function") {
      try { rows = await window.Snapshot.loadRules(); } catch (e) { rows = null; }
    }
    if (!rows || !rows.length) {
      var res = await fetch("data/rules.json", { cache: "no-store" });
      if (!res.ok) throw new Error("规则文件不存在（HTTP " + res.status + "）");
      rows = await res.json();
    }
    baseRules = normalize(rows);
    return baseRules;
  }

  async function loadRules() {
    await loadBase();
    var ov = window.RuleEngine && typeof window.RuleEngine.getOverride === "function"
      ? window.RuleEngine.getOverride() : [];
    var usingOverride = Array.isArray(ov) && ov.length > 0;
    rules = usingOverride ? normalize(ov) : baseRules.slice();
    render();
    fillSectionOptions();
    updateStatus(usingOverride);
    if (el.ruleCount) el.ruleCount.textContent = "已加载规则：" + rules.length + " 条";
  }

  function updateStatus(usingOverride) {
    var msg = usingOverride
      ? "本机已修改 · 共 " + rules.length + " 条（已生效，可发布给他人）"
      : "已发布版本 · 共 " + rules.length + " 条";
    status(msg, false);
    if (el.ruleSyncHint) {
      el.ruleSyncHint.textContent = usingOverride
        ? "改动已在本机所有看板生效；点「发布到分享链接」后其他访问者同步"
        : "当前为已发布版本；编辑后本机立即生效，再点「发布到分享链接」同步给他人";
    }
  }

  /** 保存到本机覆盖层并立刻重算全部口径 */
  function persist(message) {
    rules = normalize(rules);
    var ok = window.RuleEngine && typeof window.RuleEngine.saveOverride === "function"
      ? window.RuleEngine.saveOverride(rules) : false;
    render();
    fillSectionOptions();
    updateStatus(true);
    if (el.ruleCount) el.ruleCount.textContent = "已加载规则：" + rules.length + " 条";
    toast(message || (ok ? "已保存，本机所有看板立即生效" : "已保存，但重算失败，请刷新页面"));
    // 规则已换，已存的分组结果可能和新规则不一致，把重算入口亮出来
    markRecalcNeeded();
  }

  /* ---------------- 分组结果重算提示 ----------------
   * 保存规则只改了「怎么归类」，不会动已经存下来的分组结果。
   * 增删小组人员后必须重算一次，表上的数字才和新规则一致。
   * 但重算要遍历全部日期并回推云端，不适合在保存时自动跑，所以做个入口等用户点。
   */

  /** 当前规则里的小组人员快照，用来判断「是不是真的改动了人员」 */
  function groupRoster() {
    var defs = (window.RuleEngine && window.RuleEngine.groupDef && window.RuleEngine.groupDef()) || [];
    var list = [];
    defs.forEach(function (g) {
      list.push(g.leader.code.toLowerCase());
      (g.editors || []).forEach(function (p) { list.push(String(p.code).toLowerCase()); });
      (g.directors || []).forEach(function (p) { list.push(String(p.code).toLowerCase()); });
    });
    return list.sort().join(",");
  }

  /** 新增出来的那些代号（对比打开页面时的名单） */
  function addedCodes() {
    var before = {};
    String(rosterAtLoad || "").split(",").forEach(function (c) { if (c) before[c] = 1; });
    return groupRoster().split(",").filter(function (c) { return c && !before[c]; });
  }

  var rosterAtLoad = "";

  /** 判断是否需要重算并提示；只有人员真的变了才亮按钮，避免频繁打扰 */
  function markRecalcNeeded() {
    if (!el.recalcBtn) return;
    var now = groupRoster();
    var changed = rosterAtLoad && now && now !== rosterAtLoad;
    var can = window.GroupRecalc && window.GroupRecalc.canRecalc && window.GroupRecalc.canRecalc();
    el.recalcBtn.hidden = !(changed && can);
    if (!(changed && can)) return;

    var info = window.GroupRecalc.scan();
    // 新加进来的代号照一下形态：几乎每条素材都有、且恒定在同一位置的，
    // 多半是代理/渠道前缀或固定字段（如 xb、剪辑制作），不是人名。
    // 注意这跟归属逻辑无关——规则里没有的词本来就会被忽略、自动归「其他」，
    // 这里只是提醒「真的打算把它当人名吗」。
    var risky = (window.GroupRecalc.suspiciousCodes && addedCodes().length)
      ? window.GroupRecalc.suspiciousCodes(addedCodes()) : [];
    el.recalcBtn.textContent = risky.length
      ? "重算分组结果（新增的 " + risky.length + " 个代号不像人名）"
      : "重算分组结果（" + info.ready.length + " 天）";
    el.recalcBtn.title = risky.length
      ? risky.map(function (r) { return r.code + " —— " + r.reason; }).join("；")
      : "小组人员已变动，点这里用当前规则重算已存的 " + info.ready.length + " 天分组结果" +
        (info.missing.length ? "；另有 " + info.missing.length + " 天是早期数据、没有归类签名，无法重算" : "");
  }

  function doRecalc() {
    if (!window.GroupRecalc) { toast("重算模块未加载，请刷新页面", true); return; }
    var info = window.GroupRecalc.scan();
    if (!info.ready.length) { toast("没有可重算的日期（历史数据缺归类签名）", true); return; }

    // 拦住「把结构性前缀当人名」这种情况：一旦进了规则，它会把当天绝大部分消耗算到一个人头上
    var risky = window.GroupRecalc.suspiciousCodes
      ? window.GroupRecalc.suspiciousCodes(addedCodes()) : [];
    if (risky.length) {
      var lines = risky.map(function (r) {
        return "· " + r.code + " —— " + r.reason +
          "（出现在 " + (r.rowShare * 100).toFixed(0) + "% 的素材里）";
      }).join("\n");
      var go = window.confirm(
        "你在规则里新加了这些代号，但它们看起来不像人名：\n\n" + lines +
        "\n\n如果是代理/渠道前缀或固定字段，建议先从规则里删掉再重算——" +
        "否则它们会把整个团队的量都算到自己头上。\n\n确定按当前规则继续重算吗？"
      );
      if (!go) { toast("已取消重算，请先在规则里核对这几个代号", true); return; }
    }

    el.recalcBtn.disabled = true;
    var label = el.recalcBtn.textContent;
    el.recalcBtn.textContent = "正在重算…";
    // 让浏览器先把「正在重算」画出来，再跑同步计算
    setTimeout(function () {
      var res = window.GroupRecalc.run({
        onProgress: function (done, total) {
          el.recalcBtn.textContent = "重算中 " + done + "/" + total + "…";
        }
      });
      el.recalcBtn.disabled = false;
      el.recalcBtn.textContent = label;
      el.recalcBtn.hidden = true;
      rosterAtLoad = groupRoster();
      var msg = "已重算 " + res.updated.length + " 天分组结果";
      if (res.skipped.length) msg += "；" + res.skipped.length + " 天缺归类签名已跳过";
      if (res.failed.length) msg += "；" + res.failed.length + " 天失败";
      toast(msg, res.failed.length > 0);
      status(msg, res.failed.length > 0);
      if (el.ruleSyncHint) {
        el.ruleSyncHint.textContent = res.skipped.length
          ? "重算完成。早期 " + res.skipped.length + " 天没有归类签名，需重新导入底表才能按新规则算"
          : "重算完成，本机与分享链接的数字已与新规则一致";
      }
    }, 30);
  }

  // ------------------------------------------------------------ 渲染

  function render() {
    if (!el.ruleGroups) return;
    if (!rules.length) {
      el.ruleGroups.innerHTML = '<div class="card"><div class="rule-empty">暂无规则，点击右上角「添加规则」开始维护取数口径</div></div>';
      return;
    }
    var order = [];
    var byName = {};
    rules.forEach(function (r) {
      var name = r.section || "未分组";
      if (!byName[name]) { byName[name] = []; order.push(name); }
      byName[name].push(r);
    });
    // 板块内按 sort_order 升序展示，和实际匹配顺序一致
    order.forEach(function (name) {
      byName[name].sort(function (a, b) {
        var d = (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
        return d !== 0 ? d : (Number(a.id) || 0) - (Number(b.id) || 0);
      });
    });
    el.ruleGroups.innerHTML = order.map(function (name) {
      var list = byName[name];
      var rows = list.map(function (r) {
        var note = r.note ? '<span class="note-cell">' + esc(r.note) + '</span>' : "";
        return '<tr>'
          + '<td class="key-cell">' + esc(r.key_text) + '</td>'
          + '<td class="value-cell">' + esc(r.value_text) + (note ? '<br>' + note : "") + '</td>'
          + '<td class="op-cell"><span class="rule-op-actions">'
          + '<button class="rule-edit-btn" type="button" data-rule-id="' + esc(r.id) + '" data-rule-key="' + esc(r.key_text) + '">修改</button>'
          + '<button class="rule-delete-btn" type="button" data-rule-id="' + esc(r.id) + '" data-rule-key="' + esc(r.key_text) + '">删除</button>'
          + '</span></td>'
          + '</tr>';
      }).join("");
      var sectionAttr = esc(name);
      return '<section class="card rule-group">'
        + '<div class="card-head"><div><h2>' + esc(name) + '</h2><p>按表格顺序自上而下匹配</p></div>'
        + '<div class="rule-head-right">'
        + '<span class="badge">' + list.length + ' 条</span>'
        // 板块内新增：自动带入当前分组，省掉再选一次分组
        + '<button class="btn btn-ghost btn-sm rule-group-add" type="button" '
        + 'data-rule-section="' + sectionAttr + '" title="在本板块下新增一条关键词/条件">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">'
        + '<path d="M12 5v14M5 12h14"/></svg>'
        + '添加</button>'
        + '</div></div>'
        + '<div class="card-body" style="padding:0"><div class="table-wrap"><table class="data-table rule-table">'
        + '<thead><tr><th>关键词 / 条件</th><th>输出 / 口径</th><th>操作</th></tr></thead>'
        + '<tbody>' + rows + '</tbody></table></div></div></section>';
    }).join("");
  }

  function fillSectionOptions() {
    if (!el.ruleSection) return;
    var names = [];
    rules.forEach(function (r) {
      if (r.section && names.indexOf(r.section) === -1) names.push(r.section);
    });
    var previous = el.ruleSection.value;
    el.ruleSection.innerHTML = "";
    names.forEach(function (name) {
      var opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      el.ruleSection.appendChild(opt);
    });
    var custom = document.createElement("option");
    custom.value = "__custom__";
    custom.textContent = "自定义新分组…";
    el.ruleSection.appendChild(custom);
    if (previous && names.indexOf(previous) !== -1) el.ruleSection.value = previous;
    toggleCustomSection();
    validateRuleForm();
  }

  function toggleCustomSection() {
    if (!el.customSectionWrap || !el.ruleSection) return;
    el.customSectionWrap.hidden = el.ruleSection.value !== "__custom__";
    validateRuleForm();
  }

  function validSortOrder() {
    if (!editingRuleId) return true;
    var raw = String(el.ruleSort.value || "").trim();
    if (!raw) return false;
    return Number.isFinite(Number(raw));
  }

  function validateRuleForm() {
    if (!el.confirmRuleBtn) return;
    var section = currentSection();
    var ok = Boolean(section) && Boolean((el.ruleKey.value || "").trim())
      && Boolean((el.ruleValue.value || "").trim()) && validSortOrder();
    el.confirmRuleBtn.disabled = !ok;
  }

  function currentSection() {
    if (!el.ruleSection) return "";
    if (el.ruleSection.value === "__custom__") return (el.customSection.value || "").trim();
    return (el.ruleSection.value || "").trim();
  }

  // ------------------------------------------------------------ 弹窗

  function openModal(rule, presetSection) {
    if (!el.addRuleModal) return;
    editingRuleId = rule ? rule.id : null;
    var isEdit = rule != null;
    el.ruleKey.value = rule ? (rule.key_text || "") : "";
    el.ruleValue.value = rule ? (rule.value_text || "") : "";
    el.ruleNote.value = rule ? (rule.note || "") : "";
    el.ruleSort.value = rule ? String(rule.sort_order == null ? "" : rule.sort_order) : "";
    el.customSection.value = "";
    el.ruleModalTitle.textContent = isEdit ? "修改取数规则" : "添加取数规则";
    el.ruleModalDesc.textContent = isEdit
      ? "保存后本机所有看板立即按新口径重算"
      : (presetSection
        ? "将新增到「" + presetSection + "」板块；从上到下先命中先生效"
        : "从上到下先命中先生效；新增条目请放在更具体的位置");
    el.confirmRuleBtn.textContent = isEdit ? "确认修改" : "确认添加";
    el.ruleSortWrap.hidden = !isEdit;
    el.addRuleModal.hidden = false;

    if (rule && rule.section) {
      var hasSection = Array.prototype.some.call(el.ruleSection.options, function (opt) {
        return opt.value === rule.section;
      });
      el.ruleSection.value = hasSection ? rule.section : "__custom__";
      if (!hasSection) el.customSection.value = rule.section;
    } else if (presetSection) {
      // 从某个板块里点「添加」：分组已经确定，直接锁定到该板块
      var matched = Array.prototype.some.call(el.ruleSection.options, function (opt) {
        return opt.value === presetSection;
      });
      el.ruleSection.value = matched ? presetSection : "__custom__";
      if (!matched) el.customSection.value = presetSection;
    } else {
      el.ruleSection.selectedIndex = 0;
    }
    toggleCustomSection();
    validateRuleForm();
    setTimeout(function () { el.ruleKey.focus(); }, 40);
  }

  function closeModal() {
    if (el.addRuleModal) el.addRuleModal.hidden = true;
    editingRuleId = null;
  }

  async function addRule() {
    var section = currentSection();
    var key = (el.ruleKey.value || "").trim();
    var value = (el.ruleValue.value || "").trim();
    var note = (el.ruleNote.value || "").trim();
    if (!section || !key || !value) {
      toast("请填写分组、关键词和输出口径", true);
      return;
    }
    // 新条目排在「本板块末尾」而不是全局末尾：
    // 规则按 sort_order 自上而下匹配，插到全局末尾会被其他板块的规则先命中。
    var sameSection = rules.filter(function (r) { return r.section === section; });
    var nextOrder;
    if (sameSection.length) {
      nextOrder = Math.max.apply(null, sameSection.map(function (r) { return Number(r.sort_order) || 0; })) + 1;
    } else {
      // 新板块：接在现有最大排序值之后，保证顺序稳定
      nextOrder = rules.reduce(function (m, r) { return Math.max(m, Number(r.sort_order) || 0); }, 0) + 1;
    }
    rules.push({
      id: nextId++,
      section: section,
      key_text: key,
      value_text: value,
      note: note,
      sort_order: nextOrder
    });
    closeModal();
    persist("已在「" + section + "」下新增，本机所有看板立即生效");
  }

  async function saveRule() {
    var section = currentSection();
    var key = (el.ruleKey.value || "").trim();
    var value = (el.ruleValue.value || "").trim();
    var note = (el.ruleNote.value || "").trim();
    var sortOrder = Number(String(el.ruleSort.value || "").trim());
    if (!section || !key || !value || !Number.isFinite(sortOrder)) {
      toast("请填写分组、关键词、输出口径和排序值", true);
      return;
    }
    var target = rules.filter(function (r) { return String(r.id) === String(editingRuleId); })[0];
    if (!target) { toast("未找到该规则，请刷新后重试", true); return; }
    target.section = section;
    target.key_text = key;
    target.value_text = value;
    target.note = note;
    target.sort_order = sortOrder;
    closeModal();
    persist("规则已修改，本机所有看板立即生效");
  }

  async function deleteRule(id, key) {
    if (!window.confirm("确认删除规则「" + key + "」？删除后本机所有看板立即按剩余规则重算。")) return;
    var before = rules.length;
    rules = rules.filter(function (r) { return String(r.id) !== String(id); });
    if (rules.length === before) { toast("未找到该规则，请刷新后重试", true); return; }
    persist("规则已删除，本机所有看板立即生效");
  }

  function findRule(id) {
    return rules.filter(function (r) { return String(r.id) === String(id); })[0] || null;
  }

  // ------------------------------------------------------------ 发布 / 恢复

  function b64encode(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = "";
    var CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function b64decode(b64) {
    var bin = atob(String(b64).replace(/\s/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  async function loadRemoteConfig() {
    var res = await fetch("data/config.json", { cache: "no-store" });
    if (!res.ok) throw new Error("缺少发布配置 data/config.json");
    var cfg = await res.json();
    var gh = cfg && cfg.github;
    if (!gh || !gh.repo || !gh.path) throw new Error("发布配置不完整（需要 github.repo / github.path）");
    return gh;
  }

  function setPublishResult(text, isError) {
    if (!el.publishResult) return;
    el.publishResult.textContent = text;
    el.publishResult.style.color = isError ? "#dc2626" : "";
  }

  async function publishRules() {
    var token = (el.publishToken.value || "").trim()
      || (function () { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; } })();
    if (!token) {
      setPublishResult("请先填写发布令牌", true);
      return;
    }
    el.confirmPublishBtn.disabled = true;
    setPublishResult("正在读取远端数据包…", false);
    try {
      var gh = await loadRemoteConfig();
      var api = "https://api.github.com/repos/" + gh.repo + "/contents/" + gh.path
        + (gh.branch ? "?ref=" + encodeURIComponent(gh.branch) : "");
      var headers = {
        "Authorization": "Bearer " + token,
        "Accept": "application/vnd.github+json"
      };
      var getRes = await fetch(api, { headers: headers, cache: "no-store" });
      if (getRes.status === 401) throw new Error("令牌无效或已过期");
      if (getRes.status === 404) throw new Error("找不到数据文件，请确认仓库与路径");
      if (!getRes.ok) throw new Error("读取远端失败（HTTP " + getRes.status + "）");
      var file = await getRes.json();

      var text = b64decode(file.content || "");
      var prefix = "window.__SNAPSHOT__=";
      if (text.indexOf(prefix) !== 0) throw new Error("远端数据包格式异常");
      var body = text.slice(prefix.length).trim().replace(/;\s*$/, "");
      var data = JSON.parse(body);

      data.rules = rules.map(function (r) {
        return {
          id: r.id, section: r.section, key_text: r.key_text,
          value_text: r.value_text, note: r.note || null, sort_order: r.sort_order
        };
      });
      data.rules_updated_at = new Date().toISOString();

      var payload = prefix + JSON.stringify(data) + ";\n";
      setPublishResult("正在提交…", false);
      var putRes = await fetch("https://api.github.com/repos/" + gh.repo + "/contents/" + gh.path, {
        method: "PUT",
        headers: Object.assign({ "Content-Type": "application/json" }, headers),
        body: JSON.stringify({
          message: "更新取数规则（" + rules.length + " 条）",
          content: b64encode(payload),
          sha: file.sha,
          branch: gh.branch || undefined
        })
      });
      if (putRes.status === 401 || putRes.status === 403) throw new Error("令牌没有写入权限");
      if (!putRes.ok) {
        var errBody = "";
        try { errBody = (await putRes.json()).message || ""; } catch (e) { /* 忽略 */ }
        throw new Error("提交失败（HTTP " + putRes.status + "）" + (errBody ? "：" + errBody : ""));
      }
      try { localStorage.setItem(TOKEN_KEY, token); } catch (e) { /* 忽略 */ }
      setPublishResult("已提交，约 10 分钟内对所有访问者生效。你自己的浏览器已经是最新口径。", false);
      toast("规则已发布，约 10 分钟内对所有访问者生效");
      if (el.ruleSyncHint) {
        el.ruleSyncHint.textContent = "已发布 · 等待 CDN 刷新（约 10 分钟）后其他访问者同步";
      }
    } catch (e) {
      setPublishResult("发布失败：" + (e && e.message || e), true);
      toast("发布失败：" + (e && e.message || e), true);
    } finally {
      el.confirmPublishBtn.disabled = false;
    }
  }

  async function resetRules() {
    var has = window.RuleEngine && typeof window.RuleEngine.hasOverride === "function"
      ? window.RuleEngine.hasOverride() : false;
    if (!has) { toast("当前就是已发布版本，无需恢复"); return; }
    if (!window.confirm("确认放弃本机所有改动，回到已发布的规则？")) return;
    await window.RuleEngine.clearOverride();
    await loadRules();
    toast("已恢复为发布版规则");
  }

  // ------------------------------------------------------------ 绑定

  function bind() {
    el.addRuleBtn.addEventListener("click", function () { openModal(null); });
    el.confirmRuleBtn.addEventListener("click", function () {
      if (editingRuleId) saveRule(); else addRule();
    });
    el.ruleSection.addEventListener("change", toggleCustomSection);
    el.customSection.addEventListener("input", validateRuleForm);
    el.ruleKey.addEventListener("input", validateRuleForm);
    el.ruleValue.addEventListener("input", validateRuleForm);
    el.ruleSort.addEventListener("input", validateRuleForm);
    Array.prototype.forEach.call(document.querySelectorAll("[data-close-rule-modal]"), function (btn) {
      btn.addEventListener("click", closeModal);
    });
    el.ruleGroups.addEventListener("click", function (event) {
      // 板块内「添加」：分组自动带入，不需要再手工选
      var addBtn = event.target.closest ? event.target.closest(".rule-group-add") : null;
      if (addBtn) {
        openModal(null, addBtn.getAttribute("data-rule-section"));
        return;
      }
      var btn = event.target.closest ? event.target.closest(".rule-edit-btn, .rule-delete-btn") : null;
      if (!btn) return;
      var id = btn.getAttribute("data-rule-id");
      if (btn.classList.contains("rule-edit-btn")) {
        var rule = findRule(id);
        if (rule) openModal(rule); else toast("未找到该规则，请刷新后重试", true);
      } else {
        deleteRule(id, btn.getAttribute("data-rule-key"));
      }
    });
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape") return;
      if (el.addRuleModal && !el.addRuleModal.hidden) closeModal();
      if (el.publishModal && !el.publishModal.hidden) el.publishModal.hidden = true;
    });

    if (el.publishBtn) el.publishBtn.addEventListener("click", function () {
      if (el.publishModal) el.publishModal.hidden = false;
      setPublishResult("", false);
      var cached = "";
      try { cached = localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { /* 忽略 */ }
      if (cached) el.publishToken.value = cached;
      setTimeout(function () { el.publishToken.focus(); }, 40);
    });
    if (el.confirmPublishBtn) el.confirmPublishBtn.addEventListener("click", publishRules);
    Array.prototype.forEach.call(document.querySelectorAll("[data-close-publish-modal]"), function (btn) {
      btn.addEventListener("click", function () { el.publishModal.hidden = true; });
    });
    if (el.resetBtn) el.resetBtn.addEventListener("click", resetRules);
    if (el.recalcBtn) el.recalcBtn.addEventListener("click", doRecalc);

    // 其他标签页改了规则（含「恢复发布版」）时，本页列表同步刷新。
    // 同标签页不会触发 storage 事件，所以不会和自己刚做的改动打架。
    try {
      window.addEventListener("storage", function (e) {
        if (e.key === "wb_rules_override_v1" || e.key === "wb_dashboard_rule_sync_v1") {
          loadRules().catch(function () { /* 忽略 */ });
        }
      });
    } catch (e) { /* 忽略 */ }
  }

  async function init() {
    el.ruleStatus = document.getElementById("ruleStatus");
    el.ruleCount = document.getElementById("ruleCount");
    el.ruleSyncHint = document.getElementById("ruleSyncHint");
    el.ruleGroups = document.getElementById("ruleGroups");
    el.addRuleBtn = document.getElementById("addRuleBtn");
    el.addRuleModal = document.getElementById("addRuleModal");
    el.ruleModalTitle = document.getElementById("addRuleTitle");
    el.ruleModalDesc = document.getElementById("ruleModalDesc");
    el.confirmRuleBtn = document.getElementById("confirmAddRuleBtn");
    el.ruleSection = document.getElementById("ruleSection");
    el.customSection = document.getElementById("customSection");
    el.customSectionWrap = document.getElementById("customSectionWrap");
    el.ruleKey = document.getElementById("ruleKey");
    el.ruleValue = document.getElementById("ruleValue");
    el.ruleNote = document.getElementById("ruleNote");
    el.ruleSort = document.getElementById("ruleSort");
    el.ruleSortWrap = document.getElementById("ruleSortWrap");
    el.publishBtn = document.getElementById("publishRulesBtn");
    el.publishModal = document.getElementById("publishModal");
    el.publishToken = document.getElementById("publishToken");
    el.publishResult = document.getElementById("publishResult");
    el.confirmPublishBtn = document.getElementById("confirmPublishBtn");
    el.resetBtn = document.getElementById("resetRulesBtn");
    el.recalcBtn = document.getElementById("recalcGroupsBtn");
    el.toast = document.getElementById("toast");

    bind();
    try {
      await loadRules();
      // 记录「打开页面时」的人员名单，之后只有真正增删了人员才提示重算，
      // 否则改个方向关键词也弹「重算分组」会让人莫名其妙。
      rosterAtLoad = groupRoster();
    } catch (e) {
      status("规则加载失败：" + (e && e.message || e), true);
      toast("规则加载失败：" + (e && e.message || e), true);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
