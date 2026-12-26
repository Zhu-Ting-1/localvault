/**
 * 复制敏感内容（密码 / 恢复密钥）并安排一次自动清空。
 *
 * 只复制不管，密码会一直躺在系统剪贴板里——任何进程、任何「粘贴」都能读到。
 * 这里复制完立刻让 background 挂一个 30 秒的闹钟，到点由 offscreen 文档把剪贴板覆盖掉。
 *
 * 清空前会先核对剪贴板里还是不是当初复制的那份内容（比对 SHA-256，不传明文）：
 * 用户 30 秒内又复制了别的东西时，不能把人家的新内容误清掉。
 */
export const CLIP_CLEAR_SECONDS = 30;

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function copySecret(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
  try {
    const hash = await sha256Hex(text);
    await chrome.runtime.sendMessage({ type: 'schedule-clipboard-clear', seconds: CLIP_CLEAR_SECONDS, hash });
  } catch {
    // 扩展刚重载之类：清不掉也不能让复制本身失败
  }
}