import { useEffect, useState } from 'react';
import { copySecret } from '../../lib/clipboard';
import { send } from '../../lib/messaging';
import { matchesOrigin, parseTotp } from '../../lib/totp';
import type { VaultEntry } from '../../lib/vault';

export function Authenticator({ entries }: { entries: VaultEntry[] }) {
  const [id, setId] = useState('');
  const selected = entries.find(item => item.id === id);
  if (!entries.length) return null;
  return <div className="card">
    <div style={{ fontWeight: 650, fontSize: 12.5, marginBottom: 6 }}>身份验证器</div>
    <select id="auth-account" aria-label="选择账号" value={selected?.id ?? ''}
      onChange={event => { if (event.isTrusted) setId(event.target.value); }}>
      <option value="">选择账号</option>
      {entries.map(item => <option key={item.id} value={item.id}>{item.title} · {item.username}</option>)}
    </select>
    {selected && <AccountToken key={id} entry={selected} />}
  </div>;
}

async function activePage(entry: VaultEntry) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) throw new Error();
  const origin = new URL(tab.url).origin;
  if (!matchesOrigin(entry.urls, origin)) throw new Error();
  return { id: tab.id, windowId: tab.windowId, origin };
}

async function scanPage(entry: VaultEntry) {
  const { default: decode } = await import('jsqr');
  const page = await activePage(entry);
  const screenshot = await chrome.tabs.captureVisibleTab(page.windowId, { format: 'png' });
  const current = await activePage(entry);
  if (page.id !== current.id || page.origin !== current.origin) throw new Error();
  const image = new Image();
  image.src = screenshot;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d')!;
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, image.width, image.height);
  const value = decode(pixels.data, image.width, image.height)?.data;
  if (!value || !/^otpauth:\/\/totp\//i.test(value)) throw new Error();
  parseTotp(value);
  return value;
}

type Token = { code?: string; expires?: number; period?: number };

function AccountToken({ entry }: { entry: VaultEntry }) {
  const [input, setInput] = useState('');
  const [token, setToken] = useState<Token>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [message, setMessage] = useState('');
  const request = (action: string, config?: ReturnType<typeof parseTotp>) =>
    send<Token>('totp', { entryId: entry.id, action, config });

  useEffect(() => {
    let cancelled = false;
    if (!token) void request('read').then(result => {
      if (cancelled) return;
      if (result.ok) { setNow(Date.now()); setToken(result.data); }
      else setMessage(result.message);
    });
    if (!token?.expires || busy) return () => { cancelled = true; };
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= token.expires!) {
        setToken(undefined);
        setMessage('');
      }
    }, 500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [token, busy]);

  const run = async (action: string) => {
    setBusy(true);
    setMessage('');
    try {
      if (action === 'scan') {
        setInput('');
        setInput(await scanPage(entry));
        setMessage('已识别二维码，请核对所选账号后绑定。');
        return;
      }
      if (action === 'remove' && !confirm('移除本地密钥不会关闭网站的双重验证。请先确认有其他登录方式或恢复码。确定移除？')) return;
      const result = await request(action === 'copy' || action === 'fill' ? 'read' : action,
        action === 'add' ? parseTotp(input) : undefined);
      if (!result.ok) { setToken(undefined); setMessage(result.message); return; }
      setInput('');
      setNow(Date.now());
      setToken(result.data);
      const { code, expires } = result.data;
      if (!code || !expires) return;
      if (action === 'copy') {
        await copySecret(code);
        setMessage('已复制验证码');
      } else if (action === 'fill') {
        const page = await activePage(entry);
        const filled = await chrome.tabs.sendMessage(page.id, { type: 'fill-totp', origin: page.origin, code, expires }, { frameId: 0 });
        setMessage(filled ? '已填入验证码' : '未找到唯一的验证码框，请复制后粘贴。');
      }
    } catch {
      setMessage(action === 'scan' ? '请显示完整二维码，或手动粘贴密钥。' :
        action === 'add' ? '密钥格式不正确，请重新检查。' : '请核对账号网址，或手动复制验证码。');
    } finally { setBusy(false); }
  };
  const button = (action: string, label: string) => <button disabled={busy} onClick={event => {
    if (event.isTrusted) void run(action);
  }}>{label}</button>;
  const seconds = Math.max(0, Math.ceil(((token?.expires ?? 0) - now) / 1000));
  return <div style={{ marginTop: 8 }}>
    {token?.code && seconds > 0 && <>
      <div><strong style={{ fontSize: 22, letterSpacing: 3 }}>{token.code}</strong>　{seconds} 秒</div>
      <progress style={{ width: '100%' }} max={token.period} value={seconds} />
      <div>{button('copy', '复制')}{button('fill', '填入当前页')}{button('remove', '移除')}</div>
    </>}
    {token && !token.code && <>
      <input type="password" autoComplete="off" placeholder="粘贴密钥或二维码地址" disabled={busy}
        value={input} onChange={event => setInput(event.target.value)} />
      {button('scan', '扫描当前页二维码')}{button('add', '绑定')}
      <div className="hint">请另存恢复码</div>
    </>}
    {message && <div className="hint" role="status">{message}</div>}
  </div>;
}
