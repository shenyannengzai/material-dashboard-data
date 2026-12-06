/* 创意分层数据：顶部双导航切换（周7+7 / 月-7） */
(function () {
  "use strict";

  var tabs = document.querySelectorAll(".layer-tabs .tab[data-layer-tab]");
  var panels = document.querySelectorAll(".tab-content[data-layer-panel]");

  Array.prototype.forEach.call(tabs, function (tab) {
    tab.addEventListener("click", function () {
      var key = tab.getAttribute("data-layer-tab");
      Array.prototype.forEach.call(tabs, function (t) {
        var on = t === tab;
        t.classList.toggle("tab-active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
      });
      Array.prototype.forEach.call(panels, function (p) {
        p.hidden = p.getAttribute("data-layer-panel") !== key;
      });
    });
  });
})();
