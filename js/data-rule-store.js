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
    var lm = latestMonth(info.ready);
    var inMonth = info.ready.filter(function (d) { return monthOf(d) === lm; }).length;
    // 新加进来的代号照一下形态：几乎每条素材都有、且恒定在同一位置的，
    // 多半是代理/渠道前缀或固定字段（如 xb、剪辑制作），不是人名。
    // 注意这跟归属逻辑无关——规则里没有的词本来就会被忽略、自动归「其他」，
    // 这里只是提醒「真的打算把它当人名吗」。
    var risky = (window.GroupRecalc.suspiciousCodes && addedCodes().length)
      ? window.GroupRecalc.suspiciousCodes(addedCodes()) : [];
    el.recalcBtn.textContent = risky.length
      ? "重算分组结果（新增的 " + risky.length + " 个代号不像人名）"
      : (inMonth && inMonth !== info.ready.length
          ? "重算分组结果（本月 " + inMonth + " 天 / 全部 " + info.ready.length + " 天）"
          : "重算分组结果（" + info.ready.length + " 天）");
    el.recalcBtn.title = risky.length
      ? risky.map(function (r) { return r.code + " —— " + r.reason; }).join("；")
      : "小组人员已变动，点这里用当前规则重算分组结果（可选只算本月或全部）" +
        (info.missing.length ? "；另有 " + info.missing.length + " 天是早期数据、没有归类签名，无法重算" : "");
  }

  /**
   * 把日期按自然月分组，用于「重算本月 / 重算全部」。
   * 月份取数据里**最新**的那一天所属的月，而不是系统当前月——
   * 节假日补数、跨月回看时，系统月和数据月常常不一致，
   * 用系统月会出现「本月 0 天」这种让人困惑的结果。
   */
  function monthOf(date) {
    return String(date || "").slice(0, 7);
  }

  function latestMonth(dates) {
    var best = "";
    (dates || []).forEach(function (d) {
      var m = monthOf(d);
      if (m > best) best = m;
    });
    return best;
  }

  /**
   * 选择重算范围。返回 Promise，resolve 为 {dates,label} 或 null（取消）。
   *
   * 为什么要给这个选项（2026-12-09 用户要求）：
   * 改规则通常只关心「当前这几天的数字对不对」，重算全部会连带改写更早的历史——
   * 那些天可能已经对外报过数，不该被顺手改掉。默认落在「本月」，想改历史得主动选。
   *
   * 为什么用弹窗而不是 confirm：confirm 只有两个按钮，表达不了
   * 「本月 / 全部 / 取消」三选一；连问两次 confirm 更容易让人误点。
   */
  function pickScope(ready) {
    var lm = latestMonth(ready);
    var inMonth = ready.filter(function (d) { return monthOf(d) === lm; });
    var other = ready.length - inMonth.length;

    // 只有一个月、没有历史可改时不必多问一句
    if (!other) {
      return Promise.resolve(inMonth.length
        ? { dates: inMonth, label: "全部 " + inMonth.length + " 天" } : null);
    }

    var modal = document.getElementById("recalcScopeModal");
    var bMonth = document.getElementById("scopeMonthBtn");
    var bAll = document.getElementById("scopeAllBtn");
    var dMonth = document.getElementById("scopeMonthDesc");
    var dAll = document.getElementById("scopeAllDesc");
    var warn = document.getElementById("scopeWarn");
    if (!modal || !bMonth || !bAll) {
      // 页面没带这个弹窗（老版本 HTML）：退回 confirm，功能不能因此失效
      var yes = window.confirm(
        "重算本月 " + inMonth.length + " 天？\n\n点「确定」只算本月（" + lm + "），" +
        "点「取消」重算全部 " + ready.length + " 天（含更早 " + other + " 天历史）。");
      return Promise.resolve(yes
        ? { dates: inMonth, label: "本月 " + inMonth.length + " 天" }
        : { dates: ready, label: "全部 " + ready.length + " 天" });
    }

    if (dMonth) {
      dMonth.textContent = lm + " 的 " + inMonth.length + " 天。" +
        (other ? "更早的 " + other + " 天历史保持不动。" : "");
    }
    if (dAll) {
      dAll.textContent = "共 " + ready.length + " 天，含 " + lm + " 之前的 " + other + " 天历史。";
    }
    if (warn) {
      warn.textContent = "重算全部会改写更早 " + other +
        " 天的分组数字。如果这些天已经对外报过数，请先确认可以改。";
      warn.hidden = false;
    }

    return new Promise(function (resolve) {
      var done = false;
      function finish(val) {
        if (done) return;
        done = true;
        modal.hidden = true;
        document.removeEventListener("keydown", onKey);
        modal.querySelectorAll("[data-close-scope-modal]").forEach(function (b) {
          b.removeEventListener("click", onCancel);
        });
        bMonth.removeEventListener("click", onMonth);
        bAll.removeEventListener("click", onAll);
        resolve(val);
      }
      function onMonth() { finish({ dates: inMonth, label: "本月 " + inMonth.length + " 天" }); }
      function onAll() { finish({ dates: ready, label: "全部 " + ready.length + " 天" }); }
      function onCancel() { finish(null); }
      function onKey(e) { if (e.key === "Escape") finish(null); }

      bMonth.addEventListener("click", onMonth);
      bAll.addEventListener("click", onAll);
      modal.querySelectorAll("[data-close-scope-modal]").forEach(function (b) {
        b.addEventListener("click", onCancel);
      });
      document.addEventListener("keydown", onKey);
      modal.hidden = false;
      bMonth.focus();
    });
  }

  function doRecalc() {
    if (!window.GroupRecalc) { toast("重算模块未加载，请刷新页面", true); return; }
    var info = window.GroupRecalc.scan();
    if (!info.ready.length) { toast("没有可重算的日期（历史数据缺归类签名）", true); return; }

    // 风险代号先问：如果新加的代号根本不像人名，那这次重算本身就该被劝住，
    // 不该先让用户挑「本月还是全部」——挑得越全，错的量越大。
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

    // 风险排除后再问范围
    pickScope(info.ready).then(function (scope) {
      if (!scope) {
        toast("已取消重算。规则已保存，需要时再点「重算分组结果」", true);
        return;
      }

      el.recalcBtn.disabled = true;
      var label = el.recalcBtn.textContent;
      el.recalcBtn.textContent = "正在重算…";
      // 让浏览器先把「正在重算」画出来，再跑同步计算
      setTimeout(function () {
        var res = window.GroupRecalc.run({
          dates: scope.dates,
          onProgress: function (done, total) {
            el.recalcBtn.textContent = "重算中 " + done + "/" + total + "…";
          }
        });
        el.recalcBtn.disabled = false;
        el.recalcBtn.textContent = label;
        // 只在「全部算完」时才认为名单已对齐；只算本月的话，历史那部分仍未重算，
        // 保持按钮可点，避免用户以为已经全部生效。
        var untouched = info.ready.length - res.updated.length;
        if (!untouched) {
          rosterAtLoad = groupRoster();
          el.recalcBtn.hidden = true;
        } else {
          markRecalcNeeded();
        }

        var msg = "已重算" + scope.label + "分组结果";
        if (untouched > 0) msg += "；另有 " + untouched + " 天未重算";
        if (res.skipped.length) msg += "；" + res.skipped.length + " 天缺归类签名已跳过";
        if (res.failed.length) msg += "；" + res.failed.length + " 天失败";
        toast(msg, res.failed.length > 0);
        status(msg, res.failed.length > 0);
        if (el.ruleSyncHint) {
          if (untouched > 0) {
            el.ruleSyncHint.textContent = "已重算" + scope.label + "；更早的 " + untouched +
              " 天仍按旧规则，需要时再点一次重算";
          } else if (res.skipped.length) {
            el.ruleSyncHint.textContent = "重算完成。早期 " + res.skipped.length +
              " 天没有归类签名，需重新导入底表才能按新规则算";
          } else {
            el.ruleSyncHint.textContent = "重算完成，本机与分享链接的数字已与新规则一致";
          }
        }
      }, 30);
    });
  }

  // ------------------------------------------------------------ 渲染

  /* 当前搜索词（小写）。空串表示不过滤。
   * 为什么要按「关键词 or 输出」两边匹配：用户可能记得代号（sky），
   * 也可能记得中文名（亢宇），两种输入都要能命中同一行。 */
  var searchTerm = "";

  function escRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /** 把命中的片段用 <mark> 包起来，让人一眼看到匹配在哪 */
  function highlight(text, term) {
    var safe = esc(text);
    if (!term) return safe;
    try {
      var re = new RegExp("(" + escRe(term) + ")", "gi");
      return safe.replace(re, '<mark class="rule-hit">$1</mark>');
    } catch (e) { return safe; }
  }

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
    // ---- 搜索过滤 ----
    // 命中「关键词」或「输出/口径」都算；同时把分组也裁掉，
    // 否则 5 个空分组卡片堆在上面，还是要滚很久才看到结果。
    var term = searchTerm.trim().toLowerCase();
    var hitTotal = 0;
    if (term) {
      order = order.filter(function (name) {
        var kept = byName[name].filter(function (r) {
          return String(r.key_text || "").toLowerCase().indexOf(term) !== -1 ||
                 String(r.value_text || "").toLowerCase().indexOf(term) !== -1 ||
                 String(r.note || "").toLowerCase().indexOf(term) !== -1;
        });
        byName[name] = kept;
        hitTotal += kept.length;
        return kept.length > 0;
      });
    }
    if (el.ruleSearchCount) {
      if (!term) el.ruleSearchCount.textContent = "";
      else el.ruleSearchCount.textContent = hitTotal ? ("命中 " + hitTotal + " 条") : "没有匹配的规则";
    }
    if (el.ruleSearchClear) el.ruleSearchClear.hidden = !term;

    if (term && !order.length) {
      el.ruleGroups.innerHTML = '<div class="card"><div class="rule-empty">' +
        '没有找到包含「' + esc(searchTerm) + '」的规则。</div></div>';
      return;
    }

    el.ruleGroups.innerHTML = order.map(function (name) {
      var list = byName[name];
      var rows = list.map(function (r) {
        var note = r.note ? '<span class="note-cell">' + esc(r.note) + '</span>' : "";
        return '<tr>'
          + '<td class="key-cell">' + highlight(r.key_text, term) + '</td>'
          + '<td class="value-cell">' + highlight(r.value_text, term) + (note ? '<br>' + note : "") + '</td>'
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

    /* 搜索框：输入即过滤，不做防抖——53 条规则重渲染是毫秒级，
     * 加防抖反而让「敲完字等一下才出结果」显得迟钝。 */
    if (el.ruleSearch) {
      el.ruleSearch.addEventListener("input", function () {
        searchTerm = el.ruleSearch.value || "";
        render();
      });
      // Esc 清空，符合搜索框的习惯
      el.ruleSearch.addEventListener("keydown", function (e) {
        if (e.key === "Escape") {
          el.ruleSearch.value = "";
          searchTerm = "";
          render();
        }
      });
    }
    if (el.ruleSearchClear) {
      el.ruleSearchClear.addEventListener("click", function () {
        if (el.ruleSearch) el.ruleSearch.value = "";
        searchTerm = "";
        render();
        if (el.ruleSearch) el.ruleSearch.focus();
      });
    }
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

  /**
   * 把站点数据快照灌进 Store。
   *
   * 为什么本页需要（2026-12-09 补）：
   * 本页原来不加载 cloud.js，而「拉快照 → 写 Store」这段逻辑只存在于 cloud.js，
   * 于是本页 Store 里永远只有 seed-data 那 1 天。表现就是：重算按钮明明该能点，
   * 点下去却提示「没有可重算的日期」——因为 scan() 遍历的是 Store，Store 是空的。
   * 这里直接读快照补上，不引入 cloud.js（本页不需要云端同步，只读就够）。
   *
   * 为什么要重试：快照链路要先取 meta.json 才能定位 snap.js 版本，
   * GitHub Pages 冷启动时首个请求常要 1~9 秒（边缘未预热）；补签后 snap.js
   * 也从 948 KB 涨到 1.28 MB，一次不中就直接放弃的话，用户打开页面还是空 Store。
   * 所以这里自己退避重试，而不是依赖 Snapshot 内部那一次。
   */
  async function hydrateStore() {
    if (!window.Snapshot || !window.Store) return 0;
    var before = Object.keys(window.Store.getAll()).length;
    if (before > 3) return before;

    var daily = null;
    for (var attempt = 0; attempt < 4 && !daily; attempt++) {
      try {
        var got = await window.Snapshot.loadDaily();
        if (got && Object.keys(got).length) { daily = got; break; }
      } catch (e) { /* 继续重试 */ }
      if (attempt < 3) {
        await new Promise(function (r) { setTimeout(r, 400 * (attempt + 1)); });
      }
    }
    if (!daily) return before;

    var merged = {};
    Object.keys(daily).forEach(function (d) { merged[d] = daily[d]; });
    // 保留已有（可能是刚导入的）记录，快照只补齐缺的
    var existing = window.Store.getAll();
    Object.keys(existing).forEach(function (d) {
      if (!merged[d]) merged[d] = existing[d];
    });
    window.Store.replaceAll(merged);
    return Object.keys(merged).length;
  }

  async function init() {
    el.ruleStatus = document.getElementById("ruleStatus");
    el.ruleCount = document.getElementById("ruleCount");
    el.ruleSyncHint = document.getElementById("ruleSyncHint");
    el.ruleGroups = document.getElementById("ruleGroups");
    el.ruleSearch = document.getElementById("ruleSearch");
    el.ruleSearchCount = document.getElementById("ruleSearchCount");
    el.ruleSearchClear = document.getElementById("ruleSearchClear");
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
    // 规则就绪后再灌数据：重算靠的是 Store 里的 groupSigs，没有数据就无从重算
    await hydrateStore();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
