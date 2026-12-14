import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSocket } from '../hooks/useSocket';
import { useAuthStore } from '../stores/gameStore';

type ExportResult =
  | { ok: true; archive: ArrayBuffer; filename: string; games: number; decisions: number }
  | { ok: false; error: string };

type ExportRange = { ok: true; maxGames: number } | { ok: false; error: string };

function estimatedZipSize(games: number): string {
  if (games === 0) return '0 KiB';
  // Production sample: about 4.5 KiB for the shared files and 3.5 KiB per round.
  const kib = 4.5 + 3.5 * games;
  return kib < 1024 ? `约 ${Math.round(kib)} KiB` : `约 ${(kib / 1024).toFixed(1)} MiB`;
}

export default function Coach() {
  const navigate = useNavigate();
  const { socket, connected } = useSocket();
  const { isLoggedIn } = useAuthStore();
  const [token, setToken] = useState('');
  const [requestedGames, setRequestedGames] = useState(10);
  const [range, setRange] = useState<{ token: string; result: ExportRange } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isLoggedIn) navigate('/');
  }, [isLoggedIn, navigate]);

  const password = token.trim();
  useEffect(() => {
    if (!isLoggedIn || !connected || !password) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const result: ExportRange = await socket.timeout(10000)
          .emitWithAck('coach_export_range', { token: password });
        if (!cancelled) setRange({ token: password, result });
      } catch {
        if (!cancelled) setRange({ token: password, result: { ok: false, error: '读取可导出副数超时，请稍后重试' } });
      }
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isLoggedIn, socket, connected, password]);

  const currentRange = connected && range?.token === password ? range.result : null;
  const maxGames = currentRange?.ok ? currentRange.maxGames : 0;
  const games = Math.min(requestedGames, maxGames);
  const tickValues = [...new Set([0, 1, 2, 3, 4].map(part => Math.round(maxGames * part / 4)))];
  const rangeMessage = !password ? '输入访问口令后查看可导出副数'
    : !connected ? '正在连接服务器…'
    : !currentRange ? '正在读取可导出副数…'
    : !currentRange.ok ? currentRange.error
    : maxGames === 0 ? '暂无已结算的牌局' : '';

  async function download(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || games === 0) return;
    setBusy(true);
    setFailed(false);
    setMessage('');
    try {
      if (!socket.connected) throw new Error('与服务器的连接已断开，请稍后重试');
      const result: ExportResult = await socket.timeout(30000)
        .emitWithAck('coach_export', { token: password, games });
      if (!result.ok) throw new Error(result.error);

      const archive = new Blob([result.archive], { type: 'application/zip' });
      const url = URL.createObjectURL(archive);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`已导出 ${result.games} 副牌，包含 ${result.decisions} 条 AI 决策，ZIP 大小 ${(archive.size / 1024).toFixed(1)} KiB。`);
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error && error.message !== 'operation has timed out'
        ? error.message : '下载数据超时，请稍后重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={styles.page}>
      <div style={styles.card}>
        <div style={styles.header}>
          <h2 style={styles.title}>🃏 AI 教练</h2>
          <button className="btn-secondary" onClick={() => navigate('/lobby')}>返回大厅</button>
        </div>
        <p style={styles.hint}>下载已结算的牌局与 AI 决策。压缩包附带数据说明和分析提示词，可交给其他 Agent 复盘。</p>
        <form style={styles.form} onSubmit={download}>
          <label style={styles.label}>
            <span>访问口令</span>
            <input type="password" value={token} onChange={e => {
              if (e.target.value.trim() !== password) setRange(null);
              setToken(e.target.value);
              setMessage('');
            }} placeholder="请输入访问口令" required disabled={busy} style={styles.input} />
          </label>
          <div style={styles.selection}>
            <div style={styles.selectionHeader}>
              <label htmlFor="coach-round-count">最近结算副数</label>
              <output htmlFor="coach-round-count" style={styles.count}>{games} 副</output>
            </div>
            <input id="coach-round-count" type="range" min={0} max={maxGames} step={1} value={games}
              aria-valuetext={`${games} 副，最多 ${maxGames} 副`}
              disabled={busy || maxGames === 0} style={styles.slider}
              onChange={e => setRequestedGames(e.target.valueAsNumber)} />
            <div style={styles.ticks} aria-hidden="true">
              {tickValues.map(tick => (
                <span key={tick} style={{
                  ...styles.tick,
                  left: `${maxGames ? 100 * tick / maxGames : 0}%`,
                  transform: tick === 0 ? undefined : tick === maxGames ? 'translateX(-100%)' : 'translateX(-50%)',
                }}>{tick}</span>
              ))}
            </div>
            {rangeMessage
              ? <p role={currentRange?.ok === false ? 'alert' : 'status'} style={styles.message}>{rangeMessage}</p>
              : <p style={styles.message}>预估 ZIP 大小 <strong>{estimatedZipSize(games)}</strong></p>}
          </div>
          <div>
            <button type="submit" className="btn-primary" disabled={busy || games === 0}>
              {busy ? '正在准备…' : '下载数据'}
            </button>
          </div>
          {message && <p role={failed ? 'alert' : 'status'} style={{ ...styles.message, color: failed ? '#ff8989' : '#fff' }}>{message}</p>}
        </form>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  page: { minHeight: '100vh', background: 'linear-gradient(135deg, #0a4a2e 0%, #164a30 100%)', padding: 24, boxSizing: 'border-box' },
  card: { maxWidth: 560, margin: '0 auto', background: 'rgba(0,0,0,0.18)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 14, padding: 24 },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 8 },
  title: { margin: 0, color: '#e6b422' },
  hint: { color: 'rgba(255,255,255,0.75)', fontSize: 14, lineHeight: 1.55, marginTop: 8 },
  form: { display: 'flex', flexDirection: 'column', gap: 12 },
  label: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, color: 'rgba(255,255,255,0.85)' },
  input: { width: '100%', boxSizing: 'border-box' },
  selection: { display: 'grid', gap: 6, padding: '12px 14px', background: 'rgba(255,255,255,0.06)', borderRadius: 10 },
  selectionHeader: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, fontSize: 14 },
  count: { color: '#f2cb57', fontWeight: 700, fontVariantNumeric: 'tabular-nums' },
  slider: { width: '100%', height: 28, padding: 0, margin: 0, accentColor: '#e6b422', background: 'transparent', border: 0 },
  ticks: { height: 18, position: 'relative', margin: '-4px 4px 5px', color: 'rgba(255,255,255,0.7)' },
  tick: { position: 'absolute', top: 0, fontSize: 11, fontVariantNumeric: 'tabular-nums', borderTop: '1px solid #829589', paddingTop: 3 },
  message: { margin: 0, fontSize: 13 },
};
