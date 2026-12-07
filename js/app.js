(function () {
  var currentDate = null;
  var pending = null;
  var uploadedText = "";
  var activeTab = "upload";
  var toastTimer = null;

  var dateSelect = document.getElementById("dateSelect");
  var addModal = document.getElementById("addModal");
  var importDateInput = document.getElementById("importDate");
  var pasteArea = document.getElementById("pasteArea");
  var fileInput = document.getElementById("fileInput");
  var fileNameLabel = document.getElementById("fileName");
  var parseBtn = document.getElementById("parseBtn");
  var confirmBtn = document.getElementById("confirmBtn");
  var previewBox = document.getElementById("previewBox");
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

  /** 数据状态变化回调 */
  function onCloudChange(status) {
    var kind = status.kind || "cloud";
    syncBadge.className = "sync-badge sync-" + (["local", "cloud", "syncing", "error", "snapshot", "live", "publishing"].indexOf(kind) >= 0 ? kind : "cloud");
    syncBadgeText.textContent = {
      local: "仅本地", cloud: "实时共享", syncing: "同步中", error: "同步异常", snapshot: "静态快照", live: "实时数据", publishing: "同步上线中"
    }[kind] || "实时共享";
    syncBadge.title = status.message || status.error || (kind === "live" ? "数据已加载最新版本" : "正在加载数据");

    // 其他设备/访客更新了数据，自动刷新当前视图
    if (status.dataChanged && currentDate !== null) render();
  }

  /** 无数据时的占位提示，引导用户添加数据或重新同步 */
  function renderEmptyState() {
    ["kpiModule", "tableModule"].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.innerHTML =
        '<div class="card"><div class="card-body"><div class="empty-state">' +
          '<strong>暂无可展示的数据</strong>' +
          '<span>请点击右上角「添加表格」导入数据；若刚打开分享链接，请稍候片刻等待数据加载。</span>' +
        '</div></div></div>';
    });
    document.getElementById("moduleList").textContent = "已加载模块：" + ModuleRegistry.titles().join(" · ");
    dateSelect.value = "";
    dateSelect.removeAttribute("min");
    dateSelect.removeAttribute("max");
  }

  /** 根据当前日期渲染所有模块 */
  function render() {
    var dates = Store.getDates();
    if (!dates.length) {
      renderEmptyState();
      return;
    }
    if (!currentDate || dates.indexOf(currentDate) === -1) currentDate = dates[0];

    // dates 由 Store 按日期倒序返回：末尾是最早日期，首位是最新日期
    dateSelect.min = dates[dates.length - 1];
    dateSelect.max = dates[0];
    dateSelect.value = currentDate;

    var record = Store.getData(currentDate);
    document.getElementById("lastUpdated").textContent =
      "数据更新：" + record.updatedAt + " · " + (record.source || "—");
    document.getElementById("deleteDateBtn").hidden = dates.length <= 1;

    ModuleRegistry.renderAll({ date: currentDate, record: record });
    document.getElementById("moduleList").textContent = "已加载模块：" + ModuleRegistry.titles().join(" · ");
  }

  dateSelect.addEventListener("change", function () {
    var selected = this.value;
    if (!selected) {
      this.value = currentDate || "";
      return;
    }
    if (Store.getDates().indexOf(selected) === -1) {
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

  document.getElementById("deleteDateBtn").addEventListener("click", async function () {
    var targetDate = currentDate;
    if (Store.getDates().length <= 1) {
      showToast("至少需要保留一个日期的数据", true);
      return;
    }
    if (!window.confirm("确认删除 " + targetDate + " 的数据？此操作不可撤销。")) return;

    Store.removeData(targetDate); // 保存到本机
    currentDate = null;
    render();
    var sync = await Cloud.flushSyncs();
    if (!sync.ok) {
      showToast("已删除本机数据，但同步失败：" + sync.error, true);
    } else {
      showToast("已删除 " + targetDate + " 的数据");
    }
  });

  /* ---------- 同步到飞书 ---------- */
  var syncTop20Btn = document.getElementById("syncTop20Btn");
  if (syncTop20Btn) {
    syncTop20Btn.addEventListener("click", async function () {
      if (!currentDate) {
        showToast("当前没有可同步的日期数据，请先导入 TOP20 数据", true);
        return;
      }
      var record = Store.getData(currentDate);
      if (!record || !(record.rows || []).length) {
        showToast("当前日期没有名单数据可同步", true);
        return;
      }
      var rows = record.rows.slice();
      syncTop20Btn.disabled = true;
      showToast("正在同步到飞书…", false, true);
      var queued = await window.Cloud.enqueueFeishuSync("top20", currentDate, rows);
      if (!queued.ok) {
        syncTop20Btn.disabled = false;
        showToast(queued.error, true, true);
        return;
      }
      // 后台同步服务会自动消费队列，前端等待写入结果后直接提示
      var result = await window.Cloud.waitFeishuSync(queued.id, { interval: 250, maxAttempts: 40 });
      syncTop20Btn.disabled = false;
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

  /* ---------- 添加表格弹窗 ---------- */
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

  document.getElementById("addTableBtn").addEventListener("click", openModal);
  Array.prototype.forEach.call(addModal.querySelectorAll("[data-close-modal]"), function (el) {
    el.addEventListener("click", closeModal);
  });

  Array.prototype.forEach.call(addModal.querySelectorAll(".tab[data-tab]"), function (tab) {
    tab.addEventListener("click", function () {
      activeTab = this.getAttribute("data-tab");
      Array.prototype.forEach.call(addModal.querySelectorAll(".tab[data-tab]"), function (t) {
        t.classList.toggle("tab-active", t === tab);
      });
      Array.prototype.forEach.call(addModal.querySelectorAll(".tab-content"), function (p) {
        p.hidden = p.getAttribute("data-panel") !== activeTab;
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
      showToast("文件已读取，点击「解析并预览」继续");
    }).catch(function (err) {
      showToast(err.message || "文件读取失败", true);
    });
  }

  fileInput.addEventListener("change", function () { handleFile(this.files && this.files[0]); });

  var dropZone = document.getElementById("dropZone");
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
    var result = DataParser.buildDataset(text, importDateInput.value);
    if (!result.ok) {
      pending = null;
      confirmBtn.disabled = true;
      previewBox.hidden = true;
      showToast(result.error, true);
      return;
    }
    pending = result;
    confirmBtn.disabled = false;

    var firstDate = result.dates.slice().sort(function (a, b) { return b.localeCompare(a); })[0];
    var previewRows = result.groups[firstDate].rows.slice(0, 3);
    var overwrite = result.dates.filter(function (d) { return Store.hasDate(d); });

    document.getElementById("previewSummary").textContent =
      result.format === "raw" ? "识别为墨攻原始消耗表" : "识别为 TOP20 明细表";
    document.getElementById("previewTableWrap").innerHTML =
      '<table><thead><tr><th>日期</th><th>素材cid</th><th>素材名称</th><th>消耗</th><th>素材方向</th></tr></thead><tbody>' +
      previewRows.map(function (r) {
        return '<tr><td>' + Utils.escapeHtml(r["墨攻数据拉取时间"]) + '</td>' +
          '<td>' + Utils.escapeHtml(r["素材cid"]) + '</td>' +
          '<td>' + Utils.escapeHtml(r["素材名称"]) + '</td>' +
          '<td>' + Utils.money(r["消耗"]) + '</td>' +
          '<td>' + Utils.escapeHtml(r["素材方向"]) + '</td></tr>';
      }).join("") + '</tbody></table>';
    document.getElementById("previewNote").textContent =
      "共识别 " + result.dates.length + " 个日期（" + result.dates.join("、") + "），每个日期保留消耗最高的 20 条素材。" +
      (overwrite.length ? "注意：以下日期已有数据，确认后将覆盖：" + overwrite.join("、") : "") +
      " 确认后保存到本机。";
    previewBox.hidden = false;
  });

  confirmBtn.addEventListener("click", async function () {
    if (!pending) return;
    confirmBtn.disabled = true;
    var added = [];

    for (var i = 0; i < pending.dates.length; i++) {
      var d = pending.dates[i];
      Store.addData(d, pending.groups[d]); // 保存到本机
      // 同步写入全量底表方向聚合，分方向表立即按全日消耗口径展示
      if (window.DirectionAgg && pending.groups[d] && pending.groups[d].directionAgg) {
        window.DirectionAgg.put(d, pending.groups[d].directionAgg);
      }
      added.push(d);
    }
    var sync = await Cloud.flushSyncs();

    currentDate = added.slice().sort(function (a, b) { return b.localeCompare(a); })[0];
    closeModal();
    render();

    // 关键：导入只保证「本机有数据」，不一定「分享链接有数据」。
    // 以前这里只提示是否同步到飞书，完全没提上线状态，
    // 导致管理员以为已经发布、实际别人一直看不到（表现为"本地有、分享链接没有"）。
    var pub = (window.AutoPublish && typeof window.AutoPublish.status === "function")
      ? window.AutoPublish.status() : null;
    var dateText = "已添加 " + added.length + " 个日期的数据：" + added.join("、");

    if (!sync.ok) {
      showToast(dateText + "；同步失败：" + sync.error, true);
    } else if (pub && pub.isAdmin && !pub.hasToken) {
      // 有管理员身份但没凭证 → 分享链接不会更新，直接说结论并指向就地入口。
      // 底部会同时弹出凭证输入横幅，这里不重复讲怎么填，只说结论。
      showToast(dateText + "。⚠ 本机未配置发布凭证，分享链接不会更新；" +
        "请在下方提示框粘贴令牌在线", true);
    } else if (sync.local) {
      showToast(dateText + "，可点「同步到飞书」推送名单");
    } else {
      showToast(dateText + "，并已实时同步");
    }
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !addModal.hidden) closeModal();
  });

  /* ---------- 启动：加载数据并渲染 ---------- */
  // 取数逻辑修改器里的规则变化后，所有页面按新口径重渲染
  if (window.RuleEngine) window.RuleEngine.onChange(render);
  // 先用本地数据立即渲染，避免页面空白
  render();
  // 方向聚合必须先加载完成再允许导入：否则 put() 时内存为空，
  // 会把已持久化的历史方向数据整个覆盖掉，只剩刚导入的那一天。
  if (window.DirectionAgg) {
    window.DirectionAgg.load().then(function () { render(); });
  }
  Cloud.bootstrap(onCloudChange).then(function (result) {
    render();
    if (result.error) {
      showToast("数据加载失败：" + result.error + "。当前显示本机数据。", true);
      return;
    }
    if (result.pushed > 0) showToast("已读取 " + result.pushed + " 个日期的数据");
  });
})();
