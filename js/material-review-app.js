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
    // 去重基准的新鲜度：页面打开时加载的是上次导入时留下的基准，
    // 真正的刷新发生在「解析并预览」那一刻（现拉）。这里只如实显示基准时间，
    // 不让人误以为「打开页面就已经对过飞书」。
    var lb = MRStore.liveBaseInfo ? MRStore.liveBaseInfo() : { live: false };
    var baseNote = lb.live
      ? " · 去重基准 " + lb.count + " 条（飞书，上次拉取 " + (lb.updatedAt || "—") + "，导入前会自动重拉）"
      : " · ⚠ 去重基准 " + MRStore.dedupBaseCount() + " 条（旧快照；导入时会强制现拉，拉不到则中止）";
    document.getElementById("lastUpdated").textContent =
      "数据更新：" + (record.updatedAt || "—") + " · " + (record.source || "—") +
      (record.removedCount ? " · 去重剔除 " + record.removedCount + " 条" : "") +
      baseNote;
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
    // 重新拉一次飞书基准（正常情况下「解析」时已经现拉了，这里给人一个手动补拉的入口）
    var refreshBtn = document.getElementById("mrRefreshBaseBtn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", function () {
        refreshBase({ manual: true });
      });
    }
    r.confirmBtn.addEventListener("click", function () { doConfirm("new"); });
  })();

  /* ---------- 去重基准：导入前现拉 ---------- */
  /**
   * 每次都从飞书现拉一遍名单，成功才允许继续导入。
   * 用户选定的口径：拉不到就中止，绝不拿旧基准硬导（12.10 那批重复的根因）。
   */
  function refreshBase(opts) {
    opts = opts || {};
    var btn = document.getElementById("mrRefreshBaseBtn");

    if (!window.MRBaseApi || typeof MRBaseApi.refresh !== "function") {
      return Promise.resolve({
        ok: false,
        error: "基准刷新模块未加载（mr-feishu-base-api.js）"
      });
    }

    var label = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "拉取中…"; }

    return MRBaseApi.refresh().then(function (res) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = label || "刷新飞书基准";
      }
      if (res.ok && opts.manual) {
        showToast("去重基准已刷新：" + res.count + " 条（更新于 " + (res.updatedAt || "—") + "）");
        render();
      }
      return res;
    });
  }

  async function doParse(which) {
    activeModal = which;
    var r = modalRefs();
    var text = activeTab === "upload" ? uploadedText : r.pasteArea.value;
    if (!text || !text.trim()) { showToast("请先上传 CSV 文件或粘贴表格内容", true); return; }

    // 第一步永远是「现拉基准」：基准没拿到就不解析，避免算出错误的净新增。
    r.parseBtn.disabled = true;
    r.parseBtn.textContent = "正在拉取飞书名单…";
    var baseRes = await refreshBase();
    r.parseBtn.disabled = false;
    r.parseBtn.textContent = "解析并预览";
    if (!baseRes.ok) {
      pending = null;
      r.confirmBtn.disabled = true;
      r.preview.hidden = true;
      showToast("去重基准刷新失败，已中止导入：" + baseRes.error, true, true);
      return;
    }

    var result = MRDataParser.build(text, r.dateInput.value, "new");
    if (!result.ok) {
      pending = null; r.confirmBtn.disabled = true; r.preview.hidden = true;
      showToast(result.error, true);
      return;
    }

    // 新过审素材：先剔除测试用「错误素材」，再与飞书每日过审素材名单去重。
    function isErrorMaterial(row) {
      var name = String((row && row.name) || "").trim();
      var dir = String((row && row.direction) || "").trim();
      return name.indexOf("错误素材") === 0 || dir.indexOf("错误素材") === 0 ||
        name.indexOf("错误素材") !== -1 || dir.indexOf("错误素材") !== -1;
    }
    var removedTotal = 0;
    var selfDupTotal = 0;
    var errorDropped = 0;
    var groups = {};
    result.dates.forEach(function (d) {
      var rawRows = result.groups[d].rows;
      var validRows = rawRows.filter(function (row) {
        var bad = isErrorMaterial(row);
        if (bad) errorDropped++;
        return !bad;
      });
      // 1) 剔除本次表内重复贴的同一 CID（飞书名单管不到这一层）
      var selfOut = MRStore.dedupeSelf(validRows);
      selfDupTotal += selfOut.removedCount;
      // 2) 只与飞书名单比对；excludeDate 参数在新口径下已不参与计算
      var history = MRStore.getHistoryCids(d);
      var out = MRStore.excludeHistory(selfOut.rows, history);
      removedTotal += out.removedCount;
      var rec = result.groups[d];
      rec.rows = out.rows;
      rec.keptCount = out.rows.length;
      rec.removedCount = out.removedCount;
      rec.errorDropped = errorDropped;
      rec.selfDuplicates = selfOut.removedCount;
      rec.source = "新过审素材导入（对飞书名单去重）";
      groups[d] = rec;
    });

    pending = {
      dates: result.dates, groups: groups, totalRows: result.totalRows,
      mode: "new", removedTotal: removedTotal, selfDupTotal: selfDupTotal,
      targetDate: r.dateInput.value
    };
    r.confirmBtn.disabled = false;

    var firstKey = result.dates[0];
    var previewRows = groups[firstKey].rows;
    r.summary.textContent = "新过审素材 " + previewRows.length + " 条";

    /* 按素材创建时间排序（新→旧），并统计这批素材跨了哪几天。
     * 整份文件归入同一天（拉取日），但里面混着前几天创建的素材是常态。
     * 把分布摆出来，用户一眼就知道「12-10 这批里有多少是 1209 的、多少是 1208 的」，
     * 不用自己去数。 */
    var byDate = {};
    previewRows.forEach(function (row) {
      var d = row.reviewDate || "未知";
      byDate[d] = (byDate[d] || 0) + 1;
    });
    var sortedPreview = previewRows.slice().sort(function (a, b) {
      return String(b.reviewDate || "").localeCompare(String(a.reviewDate || ""));
    });
    var distText = Object.keys(byDate).sort().reverse().map(function (d) {
      return d.slice(5) + " " + byDate[d] + " 条";
    }).join(" ｜ ");

    r.tableWrap.innerHTML =
      '<table><thead><tr><th>素材创建时间</th><th>素材CID</th><th>素材名称</th><th>素材方向</th></tr></thead><tbody>' +
      sortedPreview.slice(0, 3).map(function (row) {
        return '<tr><td>' + Utils.escapeHtml(row.reviewDate) + '</td>' +
          '<td>' + Utils.escapeHtml(row.cid) + '</td>' +
          '<td>' + Utils.escapeHtml(row.name) + '</td>' +
          '<td>' + Utils.escapeHtml(row.direction || "未分类") + '</td></tr>';
      }).join("") + '</tbody></table>';
    r.note.textContent =
      "原始 " + result.totalRows + " 行" +
      (errorDropped ? "，剔除测试用错误素材 " + errorDropped + " 行" : "") +
      (selfDupTotal ? "，表内重复 " + selfDupTotal + " 行" : "") +
      "，与飞书每日过审素材名单（" + MRStore.dedupBaseCount() + " 条，刚拉取于 " +
      (baseRes.updatedAt || "—") + "）去重剔除 " + removedTotal + " 行，保留 " +
      (result.totalRows - removedTotal - errorDropped - selfDupTotal) + " 行" +
      "。素材创建时间分布：" + distText +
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
      var extra = pending.selfDupTotal ? "、表内重复 " + pending.selfDupTotal + " 条" : "";
      showToast("已导入新过审素材 " + totalKept + " 条（对飞书名单去重剔除 " + pending.removedTotal + " 条" + extra + "）");
    }
  }

  /* ---------- 同步到飞书（已停用） ----------
   * 需求：导入只做「对飞书每日过审素材名单去重」，不再回写飞书。
   * 入口按钮已 hidden+disabled，这里也直接不绑定逻辑，
   * 避免任何人用控制台/链接把数据又推到飞书那份表里。 */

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
