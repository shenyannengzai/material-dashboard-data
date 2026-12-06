/**
 * date-picker.js — 丝滑日历下拉面板
 *
 * 用自定义日历面板替换原生 <input type="date"> 的弹窗（原生弹窗动画由浏览器控制，
 * 无法用 CSS 调整）。面板展开动画完全复用左侧导航栏的曲线：
 *   max-height / opacity / transform / margin-top + cubic-bezier(.22,.8,.3,1)
 *
 * 原生 input 被保留为值的载体（隐藏），选中日期后写入 value 并派发 change，
 * 因此三个看板原有的 change 校验、min/max、render 逻辑全部复用，无需改动业务 JS。
 */
(function (global) {
  "use strict";

  var TARGETS = [
    "dateSelect", "bwPeriodSelect", "mrDateSelect", "overviewDateSelect", "periodDateSelect", "chartDateSelect",
    // 三个看板「导入表格」弹窗内的兜底数据统计日期
    "importDate", "bwImportDate", "mrImportDate", "mrHistoryDate"
  ];
  var OPEN_CLASS = "dp-open";
  var CLOSE_MS = 340; // 与 CSS .3s 过渡对齐，留出余量
  var WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function ymd(y, m, d) { return y + "-" + pad(m) + "-" + pad(d); }
  function parseDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
  }

  function addDays(s, n) {
    var p = parseDate(s); if (!p) return "";
    var d = new Date(p.y, p.m - 1, p.d);
    d.setDate(d.getDate() + n);
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  /** 归一到所在自然周的周一（周一为一周起点） */
  function mondayOf(s) {
    var p = parseDate(s); if (!p) return "";
    var d = new Date(p.y, p.m - 1, p.d);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  /** 周范围显示：两端均带月份，11/2 - 11/8（跨年带年份前缀） */
  function weekLabel(s) {
    var mon = mondayOf(s); if (!mon) return "";
    var sun = addDays(mon, 6);
    var a = parseDate(mon), b = parseDate(sun);
    if (a.y !== b.y) return a.y + "/" + a.m + "/" + a.d + " - " + b.y + "/" + b.m + "/" + b.d;
    return a.m + "/" + a.d + " - " + b.m + "/" + b.d;
  }
  /** 归一到所在自然月的 1 号 */
  function monthStart(s) {
    var p = parseDate(s); if (!p) return "";
    return ymd(p.y, p.m, 1);
  }
  /** 月显示：2026年11月 */
  function monthLabel(s) {
    var p = parseDate(s); if (!p) return "";
    return p.y + "年" + p.m + "月";
  }

  function enhance(input) {
    if (!input || input.__dpState) return input.__dpState;

    var wrap = document.createElement("span");
    wrap.className = "dp-wrap";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    input.classList.add("dp-native");

    var display = document.createElement("button");
    display.type = "button";
    display.className = "input dp-display";
    display.setAttribute("aria-label", input.getAttribute("aria-label") || "选择日期");
    display.innerHTML = '<span class="dp-text"></span>';
    var dpMode = input.getAttribute("data-dp-mode");
    if (dpMode === "week" || dpMode === "month") display.classList.add("dp-display-week");
    wrap.appendChild(display);

    var panel = document.createElement("div");
    panel.className = "dp-panel";
    panel.hidden = true;
    wrap.appendChild(panel);

    var weekMode = dpMode === "week";
    var monthMode = dpMode === "month";
    var state = {
      input: input, wrap: wrap, display: display, panel: panel,
      weekMode: weekMode, monthMode: monthMode,
      open: false, view: null, closeTimer: null
    };
    if (weekMode) display.setAttribute("aria-label", "选择周");
    if (monthMode) display.setAttribute("aria-label", "选择月");
    input.__dpState = state;

    // 拦截 label 默认激活与原生 showPicker，避免点到隐藏 input 弹出原生日历
    input.addEventListener("click", function (e) { e.stopImmediatePropagation(); }, true);
    display.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (state.open) close(state); else openPanel(state);
    });
    input.addEventListener("change", function () { syncText(state); });
    input.addEventListener("input", function () { syncText(state); });

    syncText(state);
    // 业务 render() 直接给 input.value 赋值不触发事件，用轻量轮询保持显示同步
    state.syncTimer = window.setInterval(function () { syncText(state); }, 500);

    return state;
  }

  function syncText(state) {
    var v = state.input.value || "";
    var txt = state.display.querySelector(".dp-text");
    var text;
    if (state.weekMode) text = v ? weekLabel(v) : "选择周";
    else if (state.monthMode) text = v ? monthLabel(v) : "选择月";
    else text = v || "选择日期";
    if (txt && txt.textContent !== text) txt.textContent = text;
  }

  function openPanel(state) {
    if (state.closeTimer) { window.clearTimeout(state.closeTimer); state.closeTimer = null; }
    syncText(state);
    var cur = parseDate(state.input.value);
    var max = parseDate(state.input.max);
    var base = cur || max || { y: new Date().getFullYear(), m: new Date().getMonth() + 1 };
    if (state.weekMode && state.input.value) {
      var mon = parseDate(mondayOf(state.input.value));
      if (mon) { base = mon; }
    }
    if (state.monthMode && state.input.value) {
      var ms = parseDate(monthStart(state.input.value));
      if (ms) { base = ms; }
    }
    state.view = { y: base.y, m: base.m };
    renderPanel(state);
    state.panel.hidden = false;   // 先显示（此时为折叠态样式）
    void state.panel.offsetHeight; // 强制回流，确保过渡动画生效
    state.wrap.classList.add(OPEN_CLASS);
    state.open = true;
  }

  function close(state) {
    state.wrap.classList.remove(OPEN_CLASS);
    state.open = false;
    state.closeTimer = window.setTimeout(function () {
      if (!state.open) state.panel.hidden = true;
      state.closeTimer = null;
    }, CLOSE_MS);
  }

  function renderPanel(state) {
    if (state.weekMode) { renderWeekPanel(state); return; }
    if (state.monthMode) { renderMonthPanel(state); return; }
    var y = state.view.y, m = state.view.m;
    var min = state.input.min, max = state.input.max, value = state.input.value;

    var head = '<div class="dp-head">' +
      '<button type="button" class="dp-nav" data-step="-1" aria-label="上个月">‹</button>' +
      '<span class="dp-ym">' + y + "年" + m + "月</span>" +
      '<button type="button" class="dp-nav" data-step="1" aria-label="下个月">›</button>' +
      "</div>";
    var wd = '<div class="dp-weekdays">' + WEEKDAYS.map(function (w) {
      return "<span>" + w + "</span>";
    }).join("") + "</div>";

    var firstDay = new Date(y, m - 1, 1);
    var start = (firstDay.getDay() + 6) % 7; // 周一为一周起点
    var total = new Date(y, m, 0).getDate();
    var cells = "";
    for (var i = 0; i < start; i++) cells += '<span class="dp-cell dp-empty"></span>';
    for (var d = 1; d <= total; d++) {
      var val = ymd(y, m, d);
      var disabled = (min && val < min) || (max && val > max);
      var cls = "dp-cell" + (disabled ? " dp-disabled" : "") + (val === value ? " dp-selected" : "");
      cells += '<button type="button" class="' + cls + '" data-val="' + val + '"' +
        (disabled ? " disabled" : "") + ">" + d + "</button>";
    }
    state.panel.innerHTML = head + wd + '<div class="dp-days">' + cells + "</div>";

    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-nav"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var step = +btn.getAttribute("data-step");
        var nm = state.view.m + step, ny = state.view.y;
        if (nm < 1) { nm = 12; ny--; }
        if (nm > 12) { nm = 1; ny++; }
        state.view = { y: ny, m: nm };
        renderPanel(state);
      });
    });
    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-cell[data-val]"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (btn.disabled) return;
        state.input.value = btn.getAttribute("data-val");
        state.input.dispatchEvent(new Event("change", { bubbles: true }));
        syncText(state);
        close(state);
      });
    });
  }

  /** 周模式面板：按「整周」选择，写入该周周一作为锚点 */
  function renderWeekPanel(state) {
    var y = state.view.y, m = state.view.m;
    var min = state.input.min, max = state.input.max, value = state.input.value;
    var selMon = value ? mondayOf(value) : "";

    var head = '<div class="dp-head">' +
      '<button type="button" class="dp-nav" data-step="-1" aria-label="上个月">‹</button>' +
      '<span class="dp-ym">' + y + "年" + m + "月</span>" +
      '<button type="button" class="dp-nav" data-step="1" aria-label="下个月">›</button>' +
      "</div>";

    // 列出与当月有交集的自然周（周一为起点）
    var first = new Date(y, m - 1, 1);
    var lastDay = new Date(y, m, 0);
    var cursor = new Date(first);
    cursor.setDate(cursor.getDate() - ((cursor.getDay() + 6) % 7)); // 当月1日所在周的周一
    var weeks = [];
    var guard = 0;
    while (cursor <= lastDay && guard++ < 10) {
      var mon = ymd(cursor.getFullYear(), cursor.getMonth() + 1, cursor.getDate());
      var sun = addDays(mon, 6);
      var p = parseDate(mon);
      // 该周若整周在数据范围之外则禁用；当周（部分在范围内）仍可选，按已有数据计算
      var disabled = (min && sun < min) || (max && mon > max);
      var cls = "dp-week-row" + (disabled ? " dp-disabled" : "") + (mon === selMon ? " dp-selected" : "");
      var label = weekLabel(mon);
      var tag = (max && sun >= max && mon <= max) ? "最新" : "";
      weeks.push('<button type="button" class="' + cls + '" data-val="' + mon + '"' +
        (disabled ? " disabled" : "") + '>' +
        '<span class="dp-week-range">' + label + '</span>' +
        (tag ? '<span class="dp-week-tag">' + tag + '</span>' : "") +
        '</button>');
      cursor.setDate(cursor.getDate() + 7);
      p = null;
    }
    state.panel.innerHTML = head +
      '<div class="dp-weekdays"><span>整周（周一 - 周日）</span></div>' +
      '<div class="dp-week-list">' + weeks.join("") + "</div>";
    state.panel.classList.add("dp-week-panel");

    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-nav"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var step = +btn.getAttribute("data-step");
        var nm = state.view.m + step, ny = state.view.y;
        if (nm < 1) { nm = 12; ny--; }
        if (nm > 12) { nm = 1; ny++; }
        state.view = { y: ny, m: nm };
        renderPanel(state);
      });
    });
    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-week-row[data-val]"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (btn.disabled) return;
        state.input.value = btn.getAttribute("data-val");
        state.input.dispatchEvent(new Event("change", { bubbles: true }));
        syncText(state);
        close(state);
      });
    });
  }

  /** 月模式面板：按「整月」选择，写入该月 1 号作为锚点 */
  function renderMonthPanel(state) {
    var y = state.view.y;
    var min = state.input.min, max = state.input.max, value = state.input.value;
    var selMonth = value ? value.slice(0, 7) : "";

    var head = '<div class="dp-head">' +
      '<button type="button" class="dp-nav" data-step="-1" aria-label="上一年">‹</button>' +
      '<span class="dp-ym">' + y + "年</span>" +
      '<button type="button" class="dp-nav" data-step="1" aria-label="下一年">›</button>' +
      "</div>";

    var months = [];
    for (var m = 1; m <= 12; m++) {
      var first = ymd(y, m, 1);
      var last = ymd(y, m, new Date(y, m, 0).getDate());
      var key = first.slice(0, 7);
      // 整月都在数据范围之外才禁用；当月（部分在范围内）仍可选
      var disabled = (min && last < min) || (max && first > max);
      var cls = "dp-month-cell" + (disabled ? " dp-disabled" : "") + (key === selMonth ? " dp-selected" : "");
      var tag = (max && last >= max && first <= max) ? "最新" : "";
      months.push('<button type="button" class="' + cls + '" data-val="' + first + '"' +
        (disabled ? " disabled" : "") + '>' +
        '<span>' + m + '月</span>' +
        (tag ? '<span class="dp-week-tag">' + tag + '</span>' : "") +
        '</button>');
    }
    state.panel.innerHTML = head +
      '<div class="dp-weekdays"><span>整月（1 日至月末）</span></div>' +
      '<div class="dp-month-list">' + months.join("") + "</div>";
    state.panel.classList.add("dp-month-panel");

    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-nav"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var step = +btn.getAttribute("data-step");
        state.view = { y: state.view.y + step, m: state.view.m };
        renderPanel(state);
      });
    });
    Array.prototype.forEach.call(state.panel.querySelectorAll(".dp-month-cell[data-val]"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (btn.disabled) return;
        state.input.value = btn.getAttribute("data-val");
        state.input.dispatchEvent(new Event("change", { bubbles: true }));
        syncText(state);
        close(state);
      });
    });
  }

  function allStates() {
    return TARGETS.map(function (id) {
      var el = document.getElementById(id);
      return el && el.__dpState;
    }).filter(Boolean);
  }

  function init() {
    TARGETS.forEach(function (id) {
      var el = document.getElementById(id);
      if (el) enhance(el);
    });
    document.addEventListener("click", function (e) {
      allStates().forEach(function (st) {
        if (st.open && !st.wrap.contains(e.target)) close(st);
      });
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      allStates().forEach(function (st) { if (st.open) close(st); });
    });
  }

  /** 弹窗打开/关闭时由业务 JS 调用，立即同步显示文本并收起面板 */
  function syncAll() {
    allStates().forEach(function (st) { syncText(st); });
  }
  function closeAll() {
    allStates().forEach(function (st) { if (st.open) close(st); });
  }

  global.DatePicker = { init: init, enhance: enhance, syncAll: syncAll, closeAll: closeAll };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})(window);
