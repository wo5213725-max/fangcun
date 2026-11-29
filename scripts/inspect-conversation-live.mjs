import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const token = (await readFile(join(process.env.LOCALAPPDATA, 'Fangcun', 'control-token.txt'), 'utf8')).trim();
const origin = process.env.FANGCUN_TEST_ORIGIN ?? 'http://127.0.0.1:43127';
const headers = { Authorization: `Bearer ${token}` };
const healthResponse = await fetch(`${origin}/api/v1/health`, { headers });
console.log('gateway', healthResponse.status, await healthResponse.json());
const pendingResponse = await fetch(`${origin}/api/v1/pending`, { headers });
const pendingData = (await pendingResponse.json()).data;
console.log('connectedPendingCount', Array.isArray(pendingData) ? pendingData.length : null);
if (process.env.CODEX_THREAD_ID) {
  const response = await fetch(`${origin}/api/v1/threads/${process.env.CODEX_THREAD_ID}`, { headers });
  const data = (await response.json()).data;
  console.log('thread', response.status, { activeTurnId: data?.activeTurnId, liveReasoning: data?.liveReasoning,
    turns: data?.result?.turns?.map(t => ({ id: t.id, status: t.status, startedAt: t.startedAt, durationMs: t.durationMs, reasoningDurationMs: t.reasoningDurationMs,
      itemCount: t.items?.length, questions: t.items?.filter(i => i.questions?.length).map(i => ({ id: i.id, delivery: i.delivery, questionCount: i.questions.length })) })) });
}
const targets = await fetch('http://127.0.0.1:9222/json/list', { signal: AbortSignal.timeout(5000) }).then(r => r.json());
console.log('webviews', targets.map(t => ({ title: t.title, url: t.url, webSocketDebuggerUrl: t.webSocketDebuggerUrl })));
