// Installed by the Windows shell only when a local startup trace was requested.
(() => {
  const mark = (name) => window.ipc?.postMessage('perf:' + name);
  let firstThumbnail = false;
  let finished = false;
  function checkViewport() {
    const wall = document.getElementById('wall');
    const scroller = document.getElementById('scroller');
    if (!wall || !scroller) return;
    const viewport = scroller.getBoundingClientRect();
    const visible = Array.from(wall.querySelectorAll('[data-photo-tile] img')).filter((img) => {
      const box = img.getBoundingClientRect();
      return box.height && box.bottom > viewport.top && box.top < viewport.bottom;
    });
    if (!visible.length || !visible.every((img) => img.complete && img.naturalWidth)) return;
    document.removeEventListener('load', onLoad, true);
    if (!finished) {
      finished = true;
      requestAnimationFrame(() => mark('first-screen'));
    }
  }
  function onLoad(event) {
    if (!event.target?.matches?.('#wall [data-photo-tile] img')) return;
    if (!firstThumbnail) {
      firstThumbnail = true;
      mark('first-thumbnail');
    }
    requestAnimationFrame(checkViewport);
  }
  document.addEventListener('load', onLoad, true);
  const watchWall = () => {
    const ready = () => {
      const wall = document.getElementById('wall');
      if (!wall || !wall.querySelector('[data-photo-tile]')) return false;
      mark('first-list');
      requestAnimationFrame(checkViewport);
      return true;
    };
    if (ready()) return;
    const observer = new MutationObserver(() => {
      if (ready()) observer.disconnect();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watchWall, { once: true });
  } else {
    watchWall();
  }
})();
