import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { getSocket } from '../hooks/useSocket';
import { useAuthStore } from '../stores/gameStore';

type ExportResult =
  | { ok: true; archive: ArrayBuffer; filename: string; games: number; decisions: number }
  | { ok: false; error: string };

export default function Coach() {
  const navigate = useNavigate();
  const { isLoggedIn } = useAuthStore();
  const [token, setToken] = useState('');
  const [games, setGames] = useState('10');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isLoggedIn) navigate('/');
  }, [isLoggedIn, navigate]);

  async function download(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setMessage('');
    try {
      const socket = getSocket();
      if (!socket.connected) throw new Error('与服务器的连接已断开，请稍后重试');
      const result: ExportResult = await socket.timeout(30000)
        .emitWithAck('coach_export', { token: token.trim(), games: Number(games) });
      if (!result.ok) throw new Error(result.error);

      const url = URL.createObjectURL(new Blob([result.archive], { type: 'application/zip' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`已导出 ${result.games} 副牌，包含 ${result.decisions} 条 AI 决策。`);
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
            <input type="password" value={token} onChange={e => setToken(e.target.value)}
              placeholder="请输入访问口令" required style={styles.input} />
          </label>
          <label style={styles.label}>
            <span>最近结算副数（1–100）</span>
            <input type="number" min={1} max={100} step={1} value={games}
              onChange={e => setGames(e.target.value)} required style={styles.input} />
          </label>
          <div>
            <button type="submit" className="btn-primary" disabled={busy || !token.trim()}>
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
  message: { margin: 0, fontSize: 13 },
};
