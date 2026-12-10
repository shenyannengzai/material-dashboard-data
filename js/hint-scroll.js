/**
 * 横向滚动提示（hint-scroll.js）
 *
 * 为什么需要它：
 * 分组数据矩阵表是「行=日期、列=成员」，成员一多宽度就顶到 2390px。
 * 而 macOS 默认不显示滚动条（滚动时才浮出来），页面上就完全看不出
 * 「右边还有内容」。用户的原话是「分组里没有亢宇」——其实亢宇就在
 * 最后一列，只差横向滚 1200px，但没人会想到去滚，也没人会知道要滚。
 *
 * 做法：任何一个 overflow-x 能滚的容器，只要内容真的溢出了，就给它挂上
 *   1. 右侧渐隐遮罩（内容被切掉的视觉暗示）
 *   2. 底部一条「← 左右拖动查看更多成员 →」提示（滚到尽头自动消失）
 * 滚到头、或者本来就不用滚，两者都自动隐藏，不制造多余噪音。
 *
 * 只依赖 DOM，不改任何业务逻辑；容器是动态渲染的，所以用 MutationObserver
 * 盯着新增的 .mx-wrap / .table-wrap 自动补挂。
 */
(function () {
  "use strict";

  var HINT_TEXT = "左右拖动查看全部成员";

  /**
   * 给一个滚动容器挂提示。
   * @param {HTMLElement} box 横向可滚的容器
   */
  function attach(box) {
    if (!box || box.__hintAttached) return;
    box.__hintAttached = true;

    // 遮罩与提示都挂在同一个定位父级里，避免影响表格布局
    if (getComputedStyle(box).position === "static") box.style.position = "relative";

    var shade = document.createElement("div");
    shade.className = "hx-shade";
    shade.setAttribute("aria-hidden", "true");

    box.appendChild(shade);

    /* 提示条不能直接插在 box 后面——分组表的 DOM 是
       「.mx-wrap（表格本体）」紧接「.source-body（口径说明）」，
       插在两者中间会把表格和它的口径注释隔开，读起来像是两张表。
       这里向上找一层，把提示挂到整块卡片的末尾，让它看起来是
       「这张表的脚注」而不是「下一段的开头」。 */
    var bar = document.createElement("div");
    bar.className = "hx-bar";
    bar.innerHTML = '<span class="hx-arrow hx-left">‹</span>' +
      '<span class="hx-text">' + HINT_TEXT + '</span>' +
      '<span class="hx-arrow hx-right">›</span>';

    var anchor = box;
    var p = box.parentNode;
    if (p) {
      // 同一父级下、紧跟着的兄弟节点若也是这张表的一部分（口径/范围说明），跳过它们
      var sib = box.nextElementSibling;
      while (sib && /source-body|source-row|table-more|table-foot/.test(sib.className || "")) {
        anchor = sib;
        sib = sib.nextElementSibling;
      }
    }
    anchor.parentNode.insertBefore(bar, anchor.nextSibling);

    /**
     * 成员快捷定位条。
     *
     * 光有「左右拖动」提示还不够：34 列、2390px，想找「亢宇」还是要
     * 一格一格横拉着数过去。所以在表格上方铺一排人名按钮，点谁就
     * 直接滚到谁那一列并闪一下，把「找一个人」从滚动搜索降成点一下。
     *
     * 只有真溢出（列多到看不全）时才生成，短表格不受影响。
     */
    var nav = null;
    function buildNav() {
      if (nav) return;
      var ths = box.querySelectorAll("thead tr:last-child th, thead tr:first-child th");
      if (!ths.length) return;
      // 取「成员名」那一行：优先第二行；只有一行表头时就用第一行
      var headRows = box.querySelectorAll("thead tr");
      var nameRow = headRows.length > 1 ? headRows[headRows.length - 1] : headRows[0];
      if (!nameRow) return;
      var cells = nameRow.children;
      var names = [];
      Array.prototype.forEach.call(cells, function (th, i) {
        var t = (th.innerText || "").replace(/\s+/g, " ").trim();
        // 跳过「总计 / 日均」这类汇总行标签和空列
        if (!t || /^(总计|日均|合计)$/.test(t)) return;
        names.push({ i: i, text: t });
      });
      if (names.length < 4) return;      // 列太少没必要做导航

      nav = document.createElement("div");
      nav.className = "hx-nav";
      var label = document.createElement("span");
      label.className = "hx-nav-label";
      label.textContent = "快速定位：";
      nav.appendChild(label);

      names.forEach(function (n) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "hx-chip";
        b.textContent = n.text;
        b.title = "跳到「" + n.text + "」这一列";
        b.addEventListener("click", function () {
          var th = nameRow.children[n.i];
          if (!th) return;
          // offsetLeft 是相对表格的；表格在 box 里，直接滚 box
          var target = th.offsetLeft - 8;
          box.scrollTo({ left: Math.max(0, target), behavior: "smooth" });
          th.classList.remove("hx-flash");
          // 强制重排，让动画能重复触发
          void th.offsetWidth;
          th.classList.add("hx-flash");
          setTimeout(function () { th.classList.remove("hx-flash"); }, 1600);
          Array.prototype.forEach.call(nav.querySelectorAll(".hx-chip"), function (c) {
            c.classList.toggle("hx-chip-on", c === b);
          });
        });
        nav.appendChild(b);
      });

      box.parentNode.insertBefore(nav, box);
    }

    buildNav();

    function update() {
      var overflow = box.scrollWidth - box.clientWidth;
      if (overflow <= 2) {           // 不需要横向滚动：提示全部撤掉
        box.classList.remove("hx-can-left", "hx-can-right");
        bar.hidden = true;
        shade.style.opacity = "0";
        return;
      }
      bar.hidden = false;
      var left = box.scrollLeft;
      var atLeft = left <= 2;
      var atRight = left >= overflow - 2;
      box.classList.toggle("hx-can-left", !atLeft);
      box.classList.toggle("hx-can-right", !atRight);
      // 右侧还有内容才压渐隐；滚到头就不压，避免遮住最后一列
      shade.style.opacity = atRight ? "0" : "1";
      bar.classList.toggle("hx-at-start", atLeft);
      bar.classList.toggle("hx-at-end", atRight);
    }

    box.addEventListener("scroll", update, { passive: true });
    // 表头吸顶 / 数据异步填充都会改变宽度，尺寸变了要重新判断
    if (window.ResizeObserver) {
      try {
        var ro = new ResizeObserver(update);
        ro.observe(box);
        var tb = box.querySelector("table");
        if (tb) ro.observe(tb);
      } catch (e) { /* 忽略 */ }
    }
    // 点击提示条：滚一屏，方便鼠标用户（Mac 触控板横向滑动不明显）
    bar.addEventListener("click", function () {
      var step = Math.max(240, Math.round(box.clientWidth * 0.8));
      box.scrollBy({ left: step, behavior: "smooth" });
    });

    box.__hxUpdate = update;
    update();
    setTimeout(update, 60);
    setTimeout(update, 400);
  }

  /** 扫描一遍页面，给所有真溢出的表格容器挂提示 */
  function scan(root) {
    // .mx-wrap / .table-wrap / .share-table-wrap 都可能横向溢出；
    // table-container-tall 之类没有固定 class 的，用「直接装 table 的块」兜一层。
    var list = (root || document).querySelectorAll(".mx-wrap, .table-wrap, .share-table-wrap");
    Array.prototype.forEach.call(list, function (el) {
      if (el.scrollWidth - el.clientWidth > 2) attach(el);
      else if (el.__hxUpdate) el.__hxUpdate();
    });
  }

  function boot() {
    scan(document);

    /**
     * 表格是「切换标签页 / 改日期」后整体重渲染的，而且很多页面是
     * 直接把 innerHTML 写进一个**已存在**的容器里——容器节点没变，
     * 所以只看 childList 的话，第一次渲染完就再也收不到通知。
     * 这里三条路一起兜：
     *   1. childList + subtree：新增/替换节点的表格
     *   2. characterData：数字重填（列宽会变）
     *   3. 定时轻扫：兜住「容器复用 + 内容变了但节点没增删」的情况，
     *      代价是每 1.2 秒查一次 querySelector，对这点 DOM 量完全可忽略。
     */
    if (window.MutationObserver) {
      var mo = new MutationObserver(function () { scan(document); });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    }

    var tick = 0;
    var timer = setInterval(function () {
      scan(document);
      // 前 30 秒密集一点（首屏渲染、异步数据陆续到位），之后放慢到 3 秒
      if (++tick > 25) { clearInterval(timer); timer = setInterval(function () { scan(document); }, 3000); }
    }, 1200);

    window.addEventListener("resize", function () { scan(document); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.HintScroll = { scan: scan, attach: attach };
})();
