/**
 * Offscreen 文档：只为「到点清空剪贴板」存在。
 *
 * 为什么需要它：MV3 的 service worker 没有剪贴板访问权，`navigator.clipboard` 在 SW 里不可用；
 * 官方给的路子就是开一个 offscreen 文档代劳，用完立刻关掉。
 *
 * 清空前先比对剪贴板当前内容是否仍是当初复制的那份（SHA-256 比对）：
 * 用户 30 秒内又复制了别的文字时，不清掉人家的新内容。读不到剪贴板时保守起见照旧清空。
 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if ((msg as { type?: string })?.type !== 'lv-clear-clipboard') return;

  void (async () => {
    const expected = String((msg as { hash?: string }).hash ?? '');
    if (expected) {
      try {
        const cur = await navigator.clipboard.readText();
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cur));
        const h = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
        if (h !== expected) {
          sendResponse({ ok: true, skipped: true }); // 已是用户后来复制的新内容，不误清
          return;
        }
      } catch {
        /* 读不到剪贴板（权限/焦点）：保守起见继续清空 */
      }
    }
    try {
      const ta = document.createElement('textarea');
      // 用空格而不是空串：部分浏览器会忽略「复制空内容」，空格能确保覆盖掉原值
      ta.value = ' ';
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      sendResponse({ ok: true });
    } catch {
      sendResponse({ ok: false });
    }
  })();
  return true;
});