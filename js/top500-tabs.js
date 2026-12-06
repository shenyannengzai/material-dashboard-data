/* 大盘top份额占比：顶部双导航切换（top500与250 / top50新素材） */
(function () {
  "use strict";

  var tabs = document.querySelectorAll(".share-tabs .tab[data-share-tab]");
  var panels = document.querySelectorAll(".tab-content[data-share-panel]");

  Array.prototype.forEach.call(tabs, function (tab) {
    tab.addEventListener("click", function () {
      var key = tab.getAttribute("data-share-tab");
      Array.prototype.forEach.call(tabs, function (t) {
        var on = t === tab;
        t.classList.toggle("tab-active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
      });
      Array.prototype.forEach.call(panels, function (p) {
        p.hidden = p.getAttribute("data-share-panel") !== key;
      });
    });
  });
})();
