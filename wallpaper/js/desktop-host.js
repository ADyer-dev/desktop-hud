/*
 * Desktop mode (HudHost.exe, issue #1): the page runs in a WebView2 window at the back of the
 * desktop, over the normal windows wallpaper. Under html.host-desktop the default backdrops are
 * transparent (hud.css), so the wallpaper shows wherever no widget, theme, image or video paints.
 * A right-click on empty space asks the host for the windows desktop background menu; on a
 * widget it does nothing. Nothing here runs in Wallpaper Engine or a plain browser.
 * Tests: companion/tools/desktop-host.test.mjs
 */
HUD.desktopHost = (function () {
  // everything that is part of the HUD rather than the desktop behind it. .hud-layer marks the
  // floating layers over the widgets: the widget menu, the settings sheet, the toasts
  const WIDGETS = '.win, #dock, #status, #settings, .hud-layer';

  /**
   * Decides whether a right-click landed on empty HUD space (the desktop) or on a widget.
   *
   * @param {{closest?: (selector: string) => unknown}|null} target - the event target
   * @returns {boolean} true for empty space; false on a widget or for a target without closest()
   * @example
   * HUD.desktopHost.isEmptySpace(document.body); // true
   */
  function isEmptySpace(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return !target.closest(WIDGETS);
  }

  /**
   * Handles contextmenu in desktop mode: never the browser menu; the desktop menu on empty space.
   *
   * @param {MouseEvent} e - the contextmenu event
   * @returns {void}
   */
  function onContextMenu(e) {
    e.preventDefault();
    if (!isEmptySpace(e.target)) return;
    const bridge = window.chrome && window.chrome.webview;
    if (bridge) bridge.postMessage({ t: 'desktopMenu', x: e.clientX, y: e.clientY });
  }

  /**
   * Switches the page into desktop mode when HudHost shows it; does nothing otherwise.
   *
   * @returns {void}
   * @example
   * HUD.desktopHost.start(); // called once by main.js
   */
  function start() {
    if (HUD.host !== 'desktop') return;
    document.documentElement.classList.add('host-desktop');
    document.addEventListener('contextmenu', onContextMenu);
  }

  return { start, isEmptySpace };
})();
