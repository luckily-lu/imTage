// Installed by the Windows shell only when a local startup trace was requested.
(() => {
  const mark = name => window.ipc.postMessage("perf:" + name);
  let firstThumbnail = false;
  function checkViewport() {
    const wall = document.getElementById("wall");
    const scroller = document.getElementById("scroller");
    if (!wall || !scroller) return;
    const viewport = scroller.getBoundingClientRect();
    const visible = Array.from(wall.querySelectorAll(".tile img")).filter(img => {
      const box = img.getBoundingClientRect();
      return box.height && box.bottom > viewport.top && box.top < viewport.bottom;
    });
    if (!visible.length || !visible.every(img => img.complete && img.naturalWidth)) return;
    document.removeEventListener("load", onLoad, true);
    if (!finished) {
      finished = true;
      requestAnimationFrame(() => mark("first-screen"));
    }
  }
  let finished = false;
  function onLoad(event) {
    if (!event.target.matches?.("#wall .tile img")) return;
    if (!firstThumbnail) {
      firstThumbnail = true;
      mark("first-thumbnail");
    }
    requestAnimationFrame(checkViewport);
  }
  document.addEventListener("load", onLoad, true);
  document.addEventListener("DOMContentLoaded", () => {
    const wall = document.getElementById("wall");
    if (!wall) return;
    const ready = () => {
      if (!wall.querySelector(".tile")) return;
      observer.disconnect();
      mark("first-list");
      requestAnimationFrame(checkViewport);
    };
    const observer = new MutationObserver(ready);
    observer.observe(wall, {childList:true});
    ready();
  });
})();
