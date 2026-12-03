import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { getSocket } from '../hooks/useSocket';
import { useAuthStore } from '../stores/gameStore';

interface CoachReport {
  summary?: string;
  issues?: Array<{ problem?: string; evidence?: string; suggestion?: string; expected_gain?: string; confidence?: string }>;
  risks?: string[];
}

export default function Coach() {
  const navigate = useNavigate();
  const { isLoggedIn } = useAuthStore();
  const [token, setToken] = useState('');
  const [games, setGames] = useState(10);
  const [decisions, setDecisions] = useState(60);
  const [baseUrl, setBaseUrl] = useState('http://192.168.150.51:3000/v1');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('HW-deepseek-v4.1-flash-1017');
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [report, setReport] = useState<CoachReport | null>(null);
  const [raw, setRaw] = useState('');
  const [meta, setMeta] = useState<any>(null);
  const socketRef = useRef<any>(null);

  useEffect(() => {
    if (!isLoggedIn) { navigate('/'); return; }
    const socket = getSocket();
    socketRef.current = socket;
    const onProgress = (d: any) => setMessage(d?.message || '分析中…');
    const onResult = (d: any) => {
      setReport(d?.report || null);
      setRaw(d?.raw || JSON.stringify(d?.report || {}, null, 2));
      setMeta(d?.meta || null);
      setStatus('done');
      setMessage('');
    };
    const onError = (d: any) => { setStatus('error'); setMessage(d?.message || '分析失败'); };
    socket.on('coach_progress', onProgress);
    socket.on('coach_result', onResult);
    socket.on('coach_error', onError);
    return () => {
      socket.off('coach_progress', onProgress);
      socket.off('coach_result', onResult);
      socket.off('coach_error', onError);
    };
  }, [isLoggedIn]);

  const analyze = () => {
    if (!token.trim()) { setStatus('error'); setMessage('请输入访问口令'); return; }
    setStatus('loading');
    setMessage('正在调用云端模型分析…');
    setReport(null); setRaw(''); setMeta(null);
    socketRef.current?.emit('coach_analyze', {
      token: token.trim(), games, decisions,
      baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), model: model.trim(),
    });
  };

  const download = () => {
    const text = raw || JSON.stringify(report || {}, null, 2);
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ai-coach-report-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const busy = status === 'loading';

  return (
    <div style={styles.page}>
      <div style={styles.card}>
        <div style={styles.header}>
          <h2 style={styles.title}>🃏 AI 教练</h2>
          <button className="btn-secondary" onClick={() => navigate('/lobby')}>返回大厅</button>
        </div>
        <p style={styles.hint}>
          服务器会把最近的对局汇总与 AI 决策明细发给模型网关（默认内网 NewAPI，可改）分析，结果在此显示并可下载。
        </p>

        <div style={styles.form}>
          <label style={styles.label}>
            <span>访问口令</span>
            <input type="password" value={token} onChange={e => setToken(e.target.value)} placeholder="请输入访问口令" style={styles.input} />
          </label>
          <div style={styles.row}>
            <label style={styles.label}>
              <span>最近局数 (1-100)</span>
              <input type="number" min={1} max={100} value={games} onChange={e => setGames(Number(e.target.value))} style={styles.input} />
            </label>
            <label style={styles.label}>
              <span>关键决策条数 (1-500)</span>
              <input type="number" min={1} max={500} value={decisions} onChange={e => setDecisions(Number(e.target.value))} style={styles.input} />
            </label>
          </div>
          <div style={styles.modelBox}>
            <div style={styles.modelTitle}>分析用模型（默认内网 NewAPI + HW-deepseek-v4.1-flash-1017；API Key 留空则用服务器默认）</div>
            <label style={styles.label}>
              <span>模型 URL</span>
              <input value={baseUrl} onChange={e => setBaseUrl(e.target.value)} style={styles.input} placeholder="http://192.168.150.51:3000/v1" />
            </label>
            <label style={styles.label}>
              <span>API Key（留空=服务器 HWCloud Key）</span>
              <input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} style={styles.input} placeholder="留空则使用服务器默认 key" />
            </label>
            <label style={styles.label}>
              <span>模型名</span>
              <input value={model} onChange={e => setModel(e.target.value)} style={styles.input} placeholder="HW-deepseek-v4.1-flash-1017" />
            </label>
          </div>
          <div style={styles.actions}>
            <button className="btn-primary" onClick={analyze} disabled={busy}>{busy ? '分析中…' : '开始分析'}</button>
            <button className="btn-secondary" onClick={download} disabled={!raw}>下载报告</button>
          </div>
          {message && <p style={{ ...styles.message, color: status === 'error' ? '#ff6b6b' : 'rgba(255,255,255,0.8)' }}>{message}</p>}
          {meta && <p style={styles.meta}>模型 {meta.model} · 局数 {meta.games} · 决策 {meta.decisions} · {meta.elapsedMs}ms · prompt {meta.promptChars} 字</p>}
        </div>

        {report && (
          <div style={styles.result}>
            {report.summary && <p style={styles.summary}>{report.summary}</p>}
            {Array.isArray(report.issues) && report.issues.length > 0 && (
              <div>
                <h3 style={styles.h3}>优化建议（{report.issues.length}）</h3>
                {report.issues.map((issue, index) => (
                  <div key={index} style={styles.issue}>
                    <div style={styles.issueTitle}>{index + 1}. {issue.problem || '（未命名问题）'} {issue.confidence ? <span style={styles.badge}>置信 {issue.confidence}</span> : null}</div>
                    {issue.evidence && <div style={styles.field}><b>证据：</b>{issue.evidence}</div>}
                    {issue.suggestion && <div style={styles.field}><b>建议：</b>{issue.suggestion}</div>}
                    {issue.expected_gain && <div style={styles.field}><b>预期收益：</b>{issue.expected_gain}</div>}
                  </div>
                ))}
              </div>
            )}
            {Array.isArray(report.risks) && report.risks.length > 0 && (
              <div>
                <h3 style={styles.h3}>风险 / 证据不足</h3>
                <ul style={styles.risks}>{report.risks.map((r, i) => <li key={i}>{r}</li>)}</ul>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  page: { minHeight: '100vh', background: 'linear-gradient(135deg, #0a4a2e 0%, #164a30 100%)', padding: 24, boxSizing: 'border-box' },
  card: { maxWidth: 900, margin: '0 auto', background: 'rgba(0,0,0,0.18)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 14, padding: 24 },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  title: { margin: 0, color: '#e6b422' },
  hint: { color: 'rgba(255,255,255,0.6)', fontSize: 13, marginTop: 0 },
  form: { display: 'flex', flexDirection: 'column', gap: 12, marginTop: 8 },
  row: { display: 'flex', gap: 12, flexWrap: 'wrap' },
  modelBox: { display: 'flex', flexDirection: 'column', gap: 10, background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 10, padding: 12 },
  modelTitle: { fontSize: 12, color: 'rgba(255,255,255,0.55)' },
  label: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, color: 'rgba(255,255,255,0.7)', flex: 1, minWidth: 160 },
  input: { width: '100%', boxSizing: 'border-box' },
  actions: { display: 'flex', gap: 12, marginTop: 4 },
  message: { fontSize: 13 },
  meta: { fontSize: 12, color: 'rgba(255,255,255,0.5)' },
  result: { marginTop: 20, display: 'flex', flexDirection: 'column', gap: 14 },
  summary: { fontSize: 15, lineHeight: 1.7, color: 'rgba(255,255,255,0.9)' },
  h3: { color: '#e6b422', fontSize: 15, margin: '4px 0' },
  issue: { background: 'rgba(255,255,255,0.05)', borderRadius: 8, padding: '10px 12px', marginBottom: 8 },
  issueTitle: { fontWeight: 600, marginBottom: 4 },
  badge: { fontSize: 11, color: '#e6b422', border: '1px solid rgba(230,180,34,0.5)', borderRadius: 4, padding: '1px 6px', marginLeft: 6 },
  field: { fontSize: 13, color: 'rgba(255,255,255,0.8)', lineHeight: 1.6 },
  risks: { margin: 0, paddingLeft: 20, fontSize: 13, color: 'rgba(255,255,255,0.7)', lineHeight: 1.6 },
};
