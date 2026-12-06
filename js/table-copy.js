/**
 * 表格复制工具：把看板当前视图按指定维度复制为 TSV，可直接粘贴到 Excel / 腾讯文档。
 * 两个看板共用，调用 TableCopy.bind(按钮 id, 列定义, 取当前行的函数)。
 */
window.TableCopy = (function () {
  var toastTimer = null;

  function toast(msg, isError) {
    var el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.className = isError ? "toast error" : "toast";
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3600);
  }

  function cell(value, numeric) {
    if (numeric) {
      var n = Number(value);
      return isFinite(n) && value !== "" && value != null ? n.toFixed(2) : "";
    }
    return String(value == null ? "" : value).replace(/[\t\r\n]+/g, " ").trim();
  }

  /** 生成纯内容的 TSV 文本（不含表头）；制表符分列、换行分行，Excel 可直接识别 */
  function buildTSV(columns, rows) {
    var lines = [];
    (rows || []).forEach(function (r) {
      lines.push(columns.map(function (c) {
        var value = r[c.key];
        if (c.transform) value = c.transform(value);
        return cell(value, c.numeric);
      }).join("\t"));
    });
    return lines.join("\r\n");
  }

  async function copyText(text) {
    // 安全上下文优先用异步剪贴板 API
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function" && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (e) { /* 权限被拒时走下方降级方案 */ }
    }
    // 兼容 http / 本地文件场景
    if (typeof document.execCommand === "function") {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) return true;
    }
    return false;
  }

  function showFallback(text, count) {
    var id = "tableCopyFallback";
    var box = document.getElementById(id);
    if (!box) {
      box = document.createElement("div");
      box.id = id;
      box.className = "modal";
      box.innerHTML =
        '<div class="modal-backdrop" data-copy-close></div>' +
        '<div class="modal-panel copy-panel" role="dialog" aria-modal="true" aria-labelledby="copyFallbackTitle">' +
          '<div class="modal-header">' +
            '<div><h2 id="copyFallbackTitle">手动复制表格数据</h2>' +
            '<p>浏览器限制了自动复制，请全选下方内容后按 Ctrl/Cmd + C，再粘贴到表格中</p></div>' +
            '<button class="icon-btn" type="button" data-copy-close aria-label="关闭">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
                '<path d="M18 6 6 18M6 6l12 12"/></svg></button>' +
          '</div>' +
          '<div class="modal-body">' +
            '<textarea id="copyFallbackText" class="textarea copy-fallback-text" readonly></textarea>' +
          '</div>' +
          '<div class="modal-footer">' +
            '<button class="btn btn-ghost" type="button" data-copy-close>关闭</button>' +
            '<button id="copyFallbackSelect" class="btn btn-primary" type="button">全选文本</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(box);
      Array.prototype.forEach.call(box.querySelectorAll("[data-copy-close]"), function (el) {
        el.addEventListener("click", function () { box.hidden = true; });
      });
      document.getElementById("copyFallbackSelect").addEventListener("click", function () {
        var t = document.getElementById("copyFallbackText");
        t.focus();
        t.select();
      });
    }
    document.getElementById("copyFallbackText").value = text;
    box.hidden = false;
    setTimeout(function () {
      var t = document.getElementById("copyFallbackText");
      if (t) { t.focus(); t.select(); }
    }, 60);
    toast("已整理 " + count + " 行数据，请手动复制", true);
  }

  /** 绑定复制按钮：getRows() 返回当前筛选后的行 */
  function bind(buttonId, columns, getRows) {
    var btn = document.getElementById(buttonId);
    if (!btn) return;
    btn.addEventListener("click", async function () {
      var rows = getRows() || [];
      if (!rows.length) {
        toast("当前没有可复制的数据", true);
        return;
      }
      var text = buildTSV(columns, rows);
      var ok = await copyText(text);
      if (ok) {
        toast("已复制 " + rows.length + " 行 × " + columns.length + " 列，可直接粘贴到 Excel / 表格");
      } else {
        showFallback(text, rows.length);
      }
    });
  }

  return { bind: bind, buildTSV: buildTSV, copyText: copyText, showFallback: showFallback };
})();
