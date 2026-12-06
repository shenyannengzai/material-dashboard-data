(function () {
  var currentDate = null;
  var pending = null;      // { dates, groups, totalRows, mode }
  var uploadedText = "";
  var activeTab = "upload";
  var activeModal = null;  // 始终为 "new"（历史过审素材从飞书同步，本地仅保留新过审导入入口）
  var toastTimer = null;

  var dateSelect = document.getElementById("mrDateSelect");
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
    if (!sticky) toastTimer = setTimeout(function () { el.hidden = true; }, 3800);
  }

  function onCloudChange(status) {
    var kind = status.kind || "cloud";
    syncBadge.className = "sync-badge sync-" + (["local", "cloud", "syncing", "error", "snapshot", "live", "publishing"].indexOf(kind) >= 0 ? kind : "cloud");
    syncBadgeText.textContent = {
      local: "仅本地", cloud: "实时共享", syncing: "同步中", error: "同步异常", snapshot: "静态快照", live: "实时数据", publishing: "同步上线中"
    }[kind] || "实时共享";
    syncBadge.title = status.message || status.error || (kind === "live" ? "数据已加载最新版本" : "正在加载数据");
    if (status.dataChanged && currentDate !== null) render();
  }

  function renderEmptyState() {
    ["mrKpiModule", "mrTableModule"].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.innerHTML =
        '<div class="card"><div class="card-body"><div class="empty-state">' +
          '<strong>暂无可展示的数据</strong>' +
          '<span>请点击「导入新过审素材」添加；若刚打开分享链接，请稍候片刻等待数据加载。</span>' +
        '</div></div></div>';
    });
    document.getElementById("moduleList").textContent = "已加载模块：" + ModuleRegistry.titles().join(" · ");
    dateSelect.value = "";
    dateSelect.removeAttribute("min");
    dateSelect.removeAttribute("max");
  }

  function render() {
    var dates = MRStore.getDates();
    if (!dates.length) { renderEmptyState(); return; }
    if (!currentDate || dates.indexOf(currentDate) === -1) currentDate = dates[0];

    // dates 按日期倒序返回：末尾是最早日期，首位是最新日期
    dateSelect.min = dates[dates.length - 1];
    dateSelect.max = dates[0];
    dateSelect.value = currentDate;

    var record = MRStore.getData(currentDate);
    document.getElementById("lastUpdated").textContent =
      "数据更新：" + (record.updatedAt || "—") + " · " + (record.source || "—") +
      (record.removedCount ? " · 去重剔除 " + record.removedCount + " 条" : "") +
      " · 去重汇总名单 " + MRStore.dedupBaseCount() + " 条（滚动累积）";
    document.getElementById("deleteMrDateBtn").hidden = dates.length <= 1;

    ModuleRegistry.renderAll({ date: currentDate, record: record });
    document.getElementById("moduleList").textContent = "已加载模块：" + ModuleRegistry.titles().join(" · ");
  }

  dateSelect.addEventListener("change", function () {
    var selected = this.value;
    if (!selected) {
      this.value = currentDate || "";
      return;
    }
    if (MRStore.getDates().indexOf(selected) === -1) {
      showToast("该日期暂无数据，请选择已有数据的日期", true);
      this.value = currentDate || "";
      return;
    }
    currentDate = selected;
    render();
  });

  dateSelect.addEventListener("click", function () {
    if (typeof this.showPicker === "function") {
      try { this.showPicker(); } catch (e) { /* 浏览器不支持时保留原生日历入口 */ }
    }
  });

  document.getElementById("deleteMrDateBtn").addEventListener("click", async function () {
    var target = currentDate;
    if (MRStore.getDates().length <= 1) { showToast("至少需要保留一个日期的数据", true); return; }
    if (!window.confirm("确认删除 " + target + " 的新过审素材？此操作不可撤销。")) return;
    MRStore.removeData(target);
    currentDate = null;
    render();
    var sync = await Cloud.flushSyncs();
    showToast(sync.ok ? "已删除" : "已删除本机数据，但同步失败：" + sync.error, !sync.ok);
  });

  /* ---------- 新过审素材上传弹窗 ---------- */
  function modalRefs() {
    return {
      modal: document.getElementById("mrAddModal"),
      dateInput: document.getElementById("mrImportDate"),
      pasteArea: document.getElementById("mrPasteArea"),
      fileInput: document.getElementById("mrFileInput"),
      fileName: document.getElementById("mrFileName"),
      parseBtn: document.getElementById("mrParseBtn"),
      confirmBtn: document.getElementById("mrConfirmBtn"),
      preview: document.getElementById("mrPreviewBox"),
      summary: document.getElementById("mrPreviewSummary"),
      tableWrap: document.getElementById("mrPreviewTableWrap"),
      note: document.getElementById("mrPreviewNote"),
      closeAttr: "data-close-mr-modal",
      tabAttr: "data-mr-tab",
      dropZoneId: "mrDropZone"
    };
  }

  function resetModalState(r) {
    pending = null;
    uploadedText = "";
    activeTab = "upload";
    r.confirmBtn.disabled = true;
    r.preview.hidden = true;
    r.dateInput.value = todayStr();
    r.pasteArea.value = "";
    r.fileInput.value = "";
    r.fileName.hidden = true;
    Array.prototype.forEach.call(r.modal.querySelectorAll(".tab"), function (t) { t.classList.remove("tab-active"); });
    var firstTab = r.modal.querySelector(".tab");
    if (firstTab) firstTab.classList.add("tab-active");
    Array.prototype.forEach.call(r.modal.querySelectorAll(".tab-content"), function (p) {
      p.hidden = p.getAttribute("data-mr-panel") !== "upload";
    });
  }

  function openModal(which) {
    activeModal = which;
    var r = modalRefs();
    resetModalState(r);
    r.modal.hidden = false;
    if (window.DatePicker) DatePicker.syncAll();
  }
  function closeModal() {
    var r = modalRefs();
    if (window.DatePicker) DatePicker.closeAll();
    r.modal.hidden = true;
    pending = null;
  }

  document.getElementById("addMrBtn").addEventListener("click", function () { openModal("new"); });

  (function () {
    var modal = document.getElementById("mrAddModal");
    Array.prototype.forEach.call(modal.querySelectorAll("[data-close-mr-modal]"), function (el) {
      el.addEventListener("click", closeModal);
    });
    Array.prototype.forEach.call(modal.querySelectorAll(".tab[data-mr-tab]"), function (tab) {
      tab.addEventListener("click", function () {
        activeTab = tab.getAttribute("data-mr-tab");
        Array.prototype.forEach.call(modal.querySelectorAll(".tab[data-mr-tab]"), function (t) {
          t.classList.toggle("tab-active", t === tab);
        });
        Array.prototype.forEach.call(modal.querySelectorAll(".tab-content"), function (p) {
          p.hidden = p.getAttribute("data-mr-panel") !== activeTab;
        });
        pending = null;
        var r = modalRefs();
        r.confirmBtn.disabled = true;
        r.preview.hidden = true;
      });
    });
  })();

  function readFileText(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || "")); };
      reader.onerror = function () { reject(new Error("文件读取失败")); };
      reader.readAsText(file, "UTF-8");
    }).then(function (text) {
      if (text.indexOf("素材") === -1 && text.toLowerCase().indexOf("cid") === -1) {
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

  function handleFile(file, r) {
    if (!file) return;
    r.fileName.textContent = "已选择：" + file.name;
    r.fileName.hidden = false;
    uploadedText = "";
    pending = null;
    r.confirmBtn.disabled = true;
    r.preview.hidden = true;
    readFileText(file).then(function (text) {
      uploadedText = text;
      showToast("文件已读取，点击「解析并预览」继续");
    }).catch(function (err) {
      showToast(err.message || "文件读取失败", true);
    });
  }

  (function () {
    var r = modalRefs();
    r.fileInput.addEventListener("change", function () { handleFile(this.files && this.files[0], r); });
    var dropZone = document.getElementById(r.dropZoneId);
    if (dropZone) {
      ["dragenter", "dragover"].forEach(function (evt) {
        dropZone.addEventListener(evt, function (e) { e.preventDefault(); dropZone.classList.add("drag-over"); });
      });
      ["dragleave", "drop"].forEach(function (evt) {
        dropZone.addEventListener(evt, function (e) { e.preventDefault(); dropZone.classList.remove("drag-over"); });
      });
      dropZone.addEventListener("drop", function (e) {
        handleFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0], r);
      });
      dropZone.addEventListener("click", function (e) { e.stopPropagation(); });
    }
    r.parseBtn.addEventListener("click", function () { doParse("new"); });
    r.confirmBtn.addEventListener("click", function () { doConfirm("new"); });
  })();

  function doParse(which) {
    activeModal = which;
    var r = modalRefs();
    var text = activeTab === "upload" ? uploadedText : r.pasteArea.value;
    if (!text || !text.trim()) { showToast("请先上传 CSV 文件或粘贴表格内容", true); return; }
    var result = MRDataParser.build(text, r.dateInput.value, "new");
    if (!result.ok) {
      pending = null; r.confirmBtn.disabled = true; r.preview.hidden = true;
      showToast(result.error, true);
      return;
    }

    // 新过审素材：先剔除测试用「错误素材」，再用历史 CID 集合去重
    // （飞书快照 + 已入库每日名单滚动累积）。错误素材不入库、不同步飞书。
    function isErrorMaterial(row) {
      var name = String((row && row.name) || "").trim();
      var dir = String((row && row.direction) || "").trim();
      return name.indexOf("错误素材") === 0 || dir.indexOf("错误素材") === 0 ||
        name.indexOf("错误素材") !== -1 || dir.indexOf("错误素材") !== -1;
    }
    var removedTotal = 0;
    var errorDropped = 0;
    var groups = {};
    result.dates.forEach(function (d) {
      var rawRows = result.groups[d].rows;
      var validRows = rawRows.filter(function (row) {
        var bad = isErrorMaterial(row);
        if (bad) errorDropped++;
        return !bad;
      });
      // 排除当前导入日期自身，避免覆盖导入时被本日已入库名单全部剔除
      var history = MRStore.getHistoryCids(d);
      var out = MRStore.excludeHistory(validRows, history);
      removedTotal += out.removedCount;
      var rec = result.groups[d];
      rec.rows = out.rows;
      rec.keptCount = out.rows.length;
      rec.removedCount = out.removedCount;
      rec.errorDropped = errorDropped;
      rec.source = "新过审素材导入（历史去重）";
      groups[d] = rec;
    });

    pending = {
      dates: result.dates, groups: groups, totalRows: result.totalRows,
      mode: "new", removedTotal: removedTotal,
      targetDate: r.dateInput.value
    };
    r.confirmBtn.disabled = false;

    var firstKey = result.dates[0];
    var previewRows = groups[firstKey].rows;
    r.summary.textContent = "新过审素材 " + previewRows.length + " 条";
    r.tableWrap.innerHTML =
      '<table><thead><tr><th>审核状态更新日期</th><th>素材CID</th><th>素材名称</th><th>素材方向</th></tr></thead><tbody>' +
      previewRows.slice(0, 3).map(function (row) {
        return '<tr><td>' + Utils.escapeHtml(row.reviewDate) + '</td>' +
          '<td>' + Utils.escapeHtml(row.cid) + '</td>' +
          '<td>' + Utils.escapeHtml(row.name) + '</td>' +
          '<td>' + Utils.escapeHtml(row.direction || "未分类") + '</td></tr>';
      }).join("") + '</tbody></table>';
    r.note.textContent =
      "原始 " + result.totalRows + " 行" +
      (errorDropped ? "，剔除测试用错误素材 " + errorDropped + " 行" : "") +
      "，按去重汇总名单（" + MRStore.dedupBaseCount() + " 条，滚动累积）去重剔除 " + removedTotal + " 行，保留 " + (result.totalRows - removedTotal - errorDropped) + " 行" +
      (firstKey && MRStore.hasDate(firstKey) ? "。注意：该日期已有数据，确认后将覆盖。" : "") +
      " 确认后实时同步到云端。";
    r.preview.hidden = false;
  }

  async function doConfirm(which) {
    if (!pending) return;
    activeModal = which;
    var r = modalRefs();
    r.confirmBtn.disabled = true;
    var totalKept = 0;

    pending.dates.forEach(function (d) {
      MRStore.addData(d, pending.groups[d]);
      totalKept += pending.groups[d].rows.length;
    });
    // 导入后日期自动跳转到用户选择的上传日期，直接展示当日过审情况
    currentDate = pending.targetDate || pending.dates[0];

    var sync = await Cloud.flushSyncs();
    closeModal();
    render();
    if (!sync.ok) {
      showToast("已保存到本机，但同步失败：" + sync.error, true);
    } else {
      showToast("已导入新过审素材 " + totalKept + " 条（去重剔除 " + pending.removedTotal + " 条），可点「同步到飞书」推送名单");
    }
  }

  /* ---------- 同步到飞书 ---------- */
  var syncMrBtn = document.getElementById("syncMrToFeishuBtn");
  if (syncMrBtn) {
    syncMrBtn.addEventListener("click", async function () {
      if (!currentDate) {
        showToast("当前没有可同步的日期数据，请先导入新过审素材", true);
        return;
      }
      var record = MRStore.getData(currentDate);
      if (!record || !(record.rows || []).length) {
        showToast("当前日期没有名单数据可同步", true);
        return;
      }
      // 云端只存压缩统计：若本机也无完整明细，不能把统计对象当名单写进飞书
      if (window.StatsCompact && window.StatsCompact.isCompact(record)) {
        showToast("该日期明细已压缩为统计口径，请重新导入当日底表后再同步飞书", true, true);
        return;
      }
      syncMrBtn.disabled = true;
      showToast("正在同步到飞书…", false, true);
      var queued = await window.Cloud.enqueueFeishuSync("review", currentDate, record.rows.slice());
      if (!queued.ok) {
        syncMrBtn.disabled = false;
        showToast(queued.error, true, true);
        return;
      }
      // 后台同步服务会自动消费队列，前端等待写入结果后直接提示
      var result = await window.Cloud.waitFeishuSync(queued.id, { interval: 250, maxAttempts: 40 });
      syncMrBtn.disabled = false;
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
    if (e.key === "Escape") {
      var a = document.getElementById("mrAddModal");
      if (a && !a.hidden) { activeModal = "new"; closeModal(); }
    }
  });

  /* ---------- 启动 ---------- */
  if (window.RuleEngine) window.RuleEngine.onChange(render);
  render();
  Cloud.bootstrap(onCloudChange).then(function (result) {
    render();
    if (result.error) {
      showToast("数据加载失败：" + result.error + "。当前显示本机数据。", true);
      return;
    }
    var pushed = (result.pushed || 0) + (result.bwPushed || 0) + (result.mrPushed || 0);
    if (pushed > 0) showToast("已读取 " + pushed + " 组数据");
  });
})();
