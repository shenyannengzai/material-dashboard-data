(function () {
  var currentPeriod = null;
  var userPickedPeriod = false; // 用户是否手动切换过周期；避免云端补齐后覆盖用户选择
  // 用户在日历上挑的那一天（单日维度）。一期跨多天时要记住挑的是哪天，
  // 否则 render() 一刷新就会被期的代表日覆盖掉，日历看起来像"没选中"。
  var pickedDate = "";
  var pending = null;
  var uploadedText = "";
  var activeTab = "upload";
  var toastTimer = null;

  var periodSelect = document.getElementById("bwPeriodSelect");
  var addModal = document.getElementById("bwAddModal");
  var importDateInput = document.getElementById("bwImportDate");
  var thresholdInput = document.getElementById("bwThresholdInput");
  var pasteArea = document.getElementById("bwPasteArea");
  var fileInput = document.getElementById("bwFileInput");
  var fileNameLabel = document.getElementById("bwFileName");
  var parseBtn = document.getElementById("bwParseBtn");
  var confirmBtn = document.getElementById("bwConfirmBtn");
  var previewBox = document.getElementById("bwPreviewBox");
  var syncBadge = document.getElementById("syncBadge");
  var syncBadgeText = document.getElementById("syncBadgeText");

  function todayStr() {
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function showToast(msg, isError, sticky) {
    var el = document.getElementById("toast");
    el.textContent = msg;
    el.className = isError ? "toast error" : "toast";
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    if (!sticky) toastTimer = setTimeout(function () { el.hidden = true; }, 3600);
  }

  function onCloudChange(status) {
    var kind = status.kind || "cloud";
    syncBadge.className = "sync-badge sync-" + (["local", "cloud", "syncing", "error", "snapshot", "live", "publishing"].indexOf(kind) >= 0 ? kind : "cloud");
    syncBadgeText.textContent = {
      local: "仅本地", cloud: "实时共享", syncing: "同步中", error: "同步异常", snapshot: "静态快照", live: "实时数据", publishing: "同步上线中"
    }[kind] || "实时共享";
    syncBadge.title = status.message || status.error || (kind === "live" ? "数据已加载最新版本" : "正在加载数据");

    // 其他设备/访客更新了数据，自动刷新当前视图
    if (status.dataChanged && currentPeriod !== null) render();
  }

  /** 无数据时的占位提示 */
  function renderEmptyState() {
    ["bwKpiModule", "bwTableModule"].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.innerHTML =
        '<div class="card"><div class="card-body"><div class="empty-state">' +
          '<strong>暂无可展示的数据</strong>' +
          '<span>请点击右上角「导入双周数据」添加；若刚打开分享链接，请稍候片刻等待数据加载。</span>' +
        '</div></div></div>';
    });
    document.getElementById("moduleList").textContent = "已加载模块：" + ModuleRegistry.titles().join(" · ");
    periodSelect.value = "";
    periodSelect.removeAttribute("min");
    periodSelect.removeAttribute("max");
  }

  /** 选出默认周期：与项目概览等其他面板一致，默认停在**最新的一期**。
   *
   *  2026-12-10 修正：旧实现是「明细行数最多的一期优先」，本意是避免落到
   *  只有几条的单日残缺周期，但副作用是——当最新一期刚导入、条数还没累积起来时，
   *  页面会自动跳回上一期（行数更多的旧周期）。用户看到的就是「打开还是老日期」，
   *  与其他面板「默认最新」的行为也不一致。
   *
   *  现在按「期末日」取最大的一期（并列时比起始日），即最新一期。
   *  唯一例外：最新一期是个空壳（无明细行且无 materialCount），
   *  此时退到次新的一期，避免首屏整片空白——但绝不因为「行数少」而跳过最新期。
   */
  function periodEndOf(p) {
    var b = BWStore.boundsOf(p);
    return b ? b.end : String(p).slice(0, 10);
  }

  function periodHasData(p) {
    var rec = BWStore.getData(p);
    if (!rec) return false;
    if (Array.isArray(rec.rows) && rec.rows.length > 0) return true;
    return !!(rec.materialCount && Number(rec.materialCount) > 0);
  }

  function pickDefaultPeriod(periods) {
    if (!periods || !periods.length) return null;
    // 按期末日倒序（同期末日再比起始日），首位即最新一期
    var sorted = periods.slice().sort(function (a, b) {
      var ea = periodEndOf(a), eb = periodEndOf(b);
      if (ea !== eb) return eb.localeCompare(ea);
      var sa = (BWStore.boundsOf(a) || {}).start || "";
      var sb = (BWStore.boundsOf(b) || {}).start || "";
      return sb.localeCompare(sa);
    });
    // 最新一期有数据 → 直接用它；是空壳则退到最近的、有数据的一期
    for (var i = 0; i < sorted.length; i++) {
      if (periodHasData(sorted[i])) return sorted[i];
    }
    return sorted[0];
  }

  /** 根据当前周期渲染所有模块 */
  function render() {
    var periods = BWStore.getPeriods();
    if (!periods.length) {
      renderEmptyState();
      return;
    }
    // 用户没手动选过时，默认停在最新一期（与其他面板「默认最新日期」一致）。
    if (!userPickedPeriod || !currentPeriod || periods.indexOf(currentPeriod) === -1) {
      currentPeriod = pickDefaultPeriod(periods);
      // 自动选期时，日历显示该期的**期末日**（最新的一天），
      // 与「默认最新」的语义对齐；旧代码显示起始日，看起来像停在更早的日期。
      var autoB = BWStore.boundsOf(currentPeriod);
      pickedDate = autoB ? autoB.end : "";
    }

    // periods 按日期倒序返回：末尾是最早周期，首位是最新周期。
    //
    // 日期筛选是**单日**维度：一期统计的是「近双周上传的素材在该期起止日内的消耗」，
    // 所以日历要让人按「天」去挑，再由那一天反查覆盖它的期。
    //
    // 这里必须给 min/max 真正的**单日**边界：
    // 旧代码直接把区间串（2026-11-06~2026-11-25）赋给 min/max，
    // 字符串比较下一个普通日期都"大于"这个串，整月格子全被判成禁用。
    var boundsAll = null;
    for (var bi = 0; bi < periods.length; bi++) {
      var b1 = BWStore.boundsOf(periods[bi]);
      if (!b1) continue;
      if (!boundsAll) boundsAll = { start: b1.start, end: b1.end };
      else {
        if (b1.start < boundsAll.start) boundsAll.start = b1.start;
        if (b1.end > boundsAll.end) boundsAll.end = b1.end;
      }
    }
    if (boundsAll) {
      periodSelect.min = boundsAll.start;
      periodSelect.max = boundsAll.end;
    } else {
      // 连 dateRange 都解析不出来时不设边界，宁可放宽也不要全禁用
      periodSelect.removeAttribute("min");
      periodSelect.removeAttribute("max");
    }

    var curBounds = BWStore.boundsOf(currentPeriod);
    // 输入框显示「用户挑的那一天」；没挑过就用该期的期末日做代表（对齐「默认最新」）
    periodSelect.value = pickedDate && curBounds &&
      pickedDate >= curBounds.start && pickedDate <= curBounds.end
      ? pickedDate
      : (curBounds ? curBounds.end : currentPeriod);

    var record = BWStore.getData(currentPeriod);
    var creation = record.creationRange ? " · 素材创建 " + record.creationRange : "";
    document.getElementById("lastUpdated").textContent =
      "数据更新：" + record.updatedAt + " · " + (record.source || "—") + creation;
    document.getElementById("deletePeriodBtn").hidden = periods.length <= 1;

    ModuleRegistry.renderAll({ date: currentPeriod, record: record });
    document.getElementById("moduleList").textContent = "已加载模块：" + ModuleRegistry.titles().join(" · ");
  }

  periodSelect.addEventListener("change", function () {
    var selected = this.value;
    if (!selected) {
      this.value = pickedDate || currentPeriod || "";
      return;
    }
    // 用户在日历上挑的是**某一天**，要反查这一天落在哪一期。
    // 旧代码拿单日去 periods 里做 indexOf，而 periods 的键是区间串，
    // 永远匹配不上 —— 于是无论点哪天都弹「该日期暂无数据」。这是本次修的核心。
    var day = String(selected).slice(0, 10);
    var period = BWStore.periodForDate(day);
    if (!period) {
      showToast("该日期暂无数据，请选择已有数据的日期", true);
      this.value = pickedDate || currentPeriod || "";
      return;
    }
    pickedDate = day;
    currentPeriod = period;
    userPickedPeriod = true; // 用户主动选择后固定下来，不再被自动纠正
    render();

    // 一期通常跨多天，让用户确认「这一天属于哪一期」，避免以为数据对不上
    var b = BWStore.boundsOf(period);
    if (b && b.start !== b.end && day >= b.start && day <= b.end) {
      showToast("已定位到 " + day + " 所在的统计期：" + b.start + " ~ " + b.end, false);
    }
  });

  periodSelect.addEventListener("click", function () {
    if (typeof this.showPicker === "function") {
      try { this.showPicker(); } catch (e) { /* 浏览器不支持时保留原生日历入口 */ }
    }
  });

  document.getElementById("deletePeriodBtn").addEventListener("click", async function () {
    var target = currentPeriod;
    if (BWStore.getPeriods().length <= 1) {
      showToast("至少需要保留一个周期的数据", true);
      return;
    }
    if (!window.confirm("确认删除 " + target + " 的双周数据？此操作不可撤销。")) return;

    BWStore.removeData(target); // 保存到本机
    currentPeriod = null;
    userPickedPeriod = false; // 删除后重新按数据完整度选默认周期
    render();
    var sync = await Cloud.flushSyncs();
    if (!sync.ok) {
      showToast("已删除本机数据，但同步失败：" + sync.error, true);
    } else {
      showToast("已删除 " + target + " 的数据");
    }
  });

  /* ---------- 导入弹窗 ---------- */
  function openModal() {
    pending = null;
    uploadedText = "";
    confirmBtn.disabled = true;
    previewBox.hidden = true;
    importDateInput.value = todayStr();
    pasteArea.value = "";
    fileInput.value = "";
    fileNameLabel.hidden = true;
    if (window.DatePicker) DatePicker.syncAll();
    addModal.hidden = false;
  }

  function closeModal() {
    if (window.DatePicker) DatePicker.closeAll();
    addModal.hidden = true;
    pending = null;
  }

  document.getElementById("addBwBtn").addEventListener("click", openModal);
  Array.prototype.forEach.call(addModal.querySelectorAll("[data-close-bw-modal]"), function (el) {
    el.addEventListener("click", closeModal);
  });

  Array.prototype.forEach.call(addModal.querySelectorAll(".tab[data-bw-tab]"), function (tab) {
    tab.addEventListener("click", function () {
      activeTab = this.getAttribute("data-bw-tab");
      Array.prototype.forEach.call(addModal.querySelectorAll(".tab[data-bw-tab]"), function (t) {
        t.classList.toggle("tab-active", t === tab);
      });
      Array.prototype.forEach.call(addModal.querySelectorAll(".tab-content"), function (p) {
        p.hidden = p.getAttribute("data-bw-panel") !== activeTab;
      });
      pending = null;
      confirmBtn.disabled = true;
      previewBox.hidden = true;
    });
  });

  function readFileText(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || "")); };
      reader.onerror = function () { reject(new Error("文件读取失败")); };
      reader.readAsText(file, "UTF-8");
    }).then(function (text) {
      if (text.indexOf("素材") === -1 && text.indexOf("cid") === -1) {
        return new Promise(function (resolve) {
          var reader2 = new FileReader();
          reader2.onload = function () { resolve(String(reader2.result || text)); };
          reader2.onerror = function () { resolve(text); };
          reader2.readAsText(file, "GBK");
        });
      }
      return text;
    });
  }

  function handleFile(file) {
    if (!file) return;
    fileNameLabel.textContent = "已选择：" + file.name;
    fileNameLabel.hidden = false;
    uploadedText = "";
    pending = null;
    confirmBtn.disabled = true;
    previewBox.hidden = true;
    readFileText(file).then(function (text) {
      uploadedText = text;
      showToast("文件已读取，点击「合并筛选并预览」继续");
    }).catch(function (err) {
      showToast(err.message || "文件读取失败", true);
    });
  }

  fileInput.addEventListener("change", function () { handleFile(this.files && this.files[0]); });

  var dropZone = document.getElementById("bwDropZone");
  ["dragenter", "dragover"].forEach(function (evt) {
    dropZone.addEventListener(evt, function (e) { e.preventDefault(); dropZone.classList.add("drag-over"); });
  });
  ["dragleave", "drop"].forEach(function (evt) {
    dropZone.addEventListener(evt, function (e) { e.preventDefault(); dropZone.classList.remove("drag-over"); });
  });
  dropZone.addEventListener("drop", function (e) {
    handleFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
  });
  dropZone.addEventListener("click", function (e) { e.stopPropagation(); });

  parseBtn.addEventListener("click", function () {
    var text = activeTab === "upload" ? uploadedText : pasteArea.value;
    if (!text || !text.trim()) {
      showToast("请先上传 CSV 文件或粘贴表格内容", true);
      return;
    }
    var threshold = Number(thresholdInput.value);
    if (!isFinite(threshold) || threshold < 0) {
      showToast("请输入有效的消耗阈值", true);
      return;
    }
    var result = BWDataParser.build(text, importDateInput.value, threshold);
    if (!result.ok) {
      pending = null;
      confirmBtn.disabled = true;
      previewBox.hidden = true;
      showToast(result.error, true);
      return;
    }
    pending = result;
    confirmBtn.disabled = false;

    document.getElementById("bwPreviewSummary").textContent =
      result.record.rows.length + " 条达标素材 · 合计 " + Utils.money(result.record.total);
    document.getElementById("bwPreviewTableWrap").innerHTML =
      '<table><thead><tr><th>消耗日期</th><th>素材cid</th><th>素材名称</th><th>消耗</th><th>素材方向</th></tr></thead><tbody>' +
      result.record.rows.slice(0, 3).map(function (r) {
        return '<tr><td>' + Utils.escapeHtml(r["消耗日期"]) + '</td>' +
          '<td>' + Utils.escapeHtml(r["素材cid"]) + '</td>' +
          '<td>' + Utils.escapeHtml(r["素材名称"]) + '</td>' +
          '<td>' + Utils.money(r["消耗"]) + '</td>' +
          '<td>' + Utils.escapeHtml(r["素材方向"]) + '</td></tr>';
      }).join("") + '</tbody></table>';
    document.getElementById("bwPreviewNote").textContent =
      "原始 " + result.totalRows + " 行，其中 " + result.matchedRows + " 行消耗达标；按素材 CID 合并后为 " +
      result.record.rows.length + " 条，周期：" + result.period +
      (result.record.creationRange ? "，素材创建时间：" + result.record.creationRange : "") +
      (BWStore.hasPeriod(result.period) ? "。注意：该周期已有数据，确认后将覆盖。" : "") +
      "确认后保存到本机。";
    previewBox.hidden = false;
  });

  confirmBtn.addEventListener("click", async function () {
    if (!pending) return;
    confirmBtn.disabled = true;
    var importedPeriod = pending.period;
    var importedCount = pending.record.rows.length;
    BWStore.addData(importedPeriod, pending.record); // 保存到本机
    currentPeriod = importedPeriod;
    userPickedPeriod = true; // 导入后停留在刚导入的周期
    var sync = await Cloud.flushSyncs();

    closeModal();
    render();
    if (!sync.ok) {
      showToast("已保存到本机，但同步失败：" + sync.error, true);
    } else if (sync.local) {
      showToast("已导入「" + importedPeriod + "」共 " + importedCount + " 条素材" +
        "，可点「同步到飞书」推送名单");
    } else {
      showToast("已导入「" + importedPeriod + "」共 " + importedCount + " 条素材" +
        "，并已实时同步");
    }
  });

  /* ---------- 同步到飞书 ---------- */
  var syncBtn = document.getElementById("syncToFeishuBtn");
  if (syncBtn) {
    syncBtn.addEventListener("click", async function () {
      if (!currentPeriod) {
        showToast("当前没有可同步的日期数据，请先导入双周数据", true);
        return;
      }
      var record = BWStore.getData(currentPeriod);
      if (!record || !(record.rows || []).length) {
        showToast("当前日期没有名单数据可同步", true);
        return;
      }
      // 云端只存压缩统计：若本机也无完整明细，不能把统计对象当名单写进飞书
      if (window.StatsCompact && window.StatsCompact.isCompact(record)) {
        showToast("该周期明细已压缩为统计口径，请重新导入双周底表后再同步飞书", true, true);
        return;
      }
      syncBtn.disabled = true;
      showToast("正在同步到飞书…", false, true);
      var queued = await window.Cloud.enqueueFeishuSync("biweekly", currentPeriod, record.rows.slice());
      if (!queued.ok) {
        syncBtn.disabled = false;
        showToast(queued.error, true, true);
        return;
      }
      // 后台同步服务会自动消费队列，前端等待写入结果后直接提示
      var result = await window.Cloud.waitFeishuSync(queued.id, { interval: 250, maxAttempts: 40 });
      syncBtn.disabled = false;
      if (result.ok) {
        showToast("已同步到飞书");
        return;
      }
      if (result.pending) {
        showToast(result.error || "同步请求已排队，处理完成后写入飞书");
        return;
      }
      showToast("同步失败：" + (result.error || "请稍后重试"), true, true);
    });
  }

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !addModal.hidden) closeModal();
  });

  /* ---------- 启动 ---------- */
  if (window.RuleEngine) window.RuleEngine.onChange(render);
  // 先用本地数据立即渲染，避免页面空白
  render();
  Cloud.bootstrap(onCloudChange).then(function (result) {
    render();
    if (result.error) {
      showToast("数据加载失败：" + result.error + "。当前显示本机数据。", true);
      return;
    }
    var pushed = (result.pushed || 0) + (result.bwPushed || 0);
    if (pushed > 0) showToast("已读取 " + pushed + " 组数据");
  });
})();
