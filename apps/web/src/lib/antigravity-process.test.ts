import assert from 'node:assert/strict';
import test from 'node:test';
import {formatThinkingDuration, groupAntigravityProcess, processPreview, summarizeProcessGroup} from './antigravity-process';
const step=(index:number,roles:string[])=>({index,messages:roles.map(role=>({role,text:role}))});
test('folds all adjacent activity including reasoning beside the final reply',()=>{
 const groups=groupAntigravityProcess([step(0,['user']),step(1,['reasoning']),step(2,['tool']),step(3,['reasoning','assistant'])]);
 assert.deepEqual(groups.map(g=>[g.kind,g.steps.length]),[['message',1],['process',3],['message',1]]);
 assert.deepEqual(groups[2].steps[0].messages.map(m=>m.role),['assistant']);
 assert.equal(groups.flatMap(g=>g.steps.flatMap(s=>s.messages)).length,5);
});
test('keeps pagination gaps and pending questions outside a process group',()=>{
 const groups=groupAntigravityProcess([step(1,['reasoning']),step(5,['tool']),{...step(6,[]),pending:{kind:'askQuestion'}}]);
 assert.deepEqual(groups.map(g=>g.kind),['process','process','message']);
});
test('keeps reply attachments visible and ongoing activity in the same stable group',()=>{
 const base=[step(0,['user']),step(1,['reasoning'])];
 assert.equal(groupAntigravityProcess(base).at(-1)?.steps[0].index,groupAntigravityProcess([...base,step(2,['tool'])]).at(-1)?.steps[0].index);
 const groups=groupAntigravityProcess([{...step(3,['reasoning','assistant']),attachments:[{url:'/image'}]}]);
 assert.deepEqual(groups[0].steps[0].attachments,[]);assert.equal(groups[1].steps[0].attachments.length,1);
});

test('processPreview returns up to 3 recent readable labels with fallback and truncation', () => {
  const items = processPreview([
    { index: 1, label: '较早步骤' },
    { index: 2, label: '读取 05B_资产语义.json · 14 个条目' },
    { index: 3, messages: [{ role: 'reasoning', text: '\n\n## **检查** `COLOR` 变体依赖是否完整并确认有没有遗漏多余的项目路径信息超过四十个字' }] },
    { index: 4, messages: [] },
  ]);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], { id: '2', label: '读取 05B_资产语义.json · 14 个条目' });
  assert.equal(items[1].id, '3');
  assert.ok(Array.from(items[1].label).length <= 41);
  assert.ok(!items[1].label.includes('**'));
  assert.deepEqual(items[2], { id: '4', label: '操作已记录' });
});

test('keeps inlineMedia MCP steps visible outside folded process groups', () => {
  const groups = groupAntigravityProcess([
    step(0, ['user']),
    step(1, ['reasoning']),
    { index: 2, label: 'call_mcp_tool', messages: [], inlineMedia: { title: '样片', items: [{ id: 'v1' }] } },
    step(3, ['assistant']),
  ]);
  assert.deepEqual(groups.map((g) => [g.kind, g.steps[0].index]), [
    ['message', 0],
    ['process', 1],
    ['message', 2],
    ['message', 3],
  ]);
});

test('summarizeProcessGroup extracts latest focus and checklist while excluding meta steps from preview', () => {
  const steps = [
    { index: 1, kind: 'focus' as const, focus: '旧阶段', label: '旧阶段', messages: [] },
    {
      index: 2,
      kind: 'steps' as const,
      checklist: [{ title: '第一步', status: 'in_progress' as const }],
      label: '第一步（0/1）',
      messages: [],
    },
    { index: 3, kind: 'tool' as const, label: '运行 · 检查目录结构', messages: [] },
    { index: 4, kind: 'focus' as const, focus: '升级前端过程轨与中文步骤清单', label: '升级前端过程轨与中文步骤清单', messages: [] },
    {
      index: 5,
      kind: 'steps' as const,
      checklist: [
        { title: '第一步', status: 'done' as const },
        { title: '第二步', status: 'in_progress' as const },
      ],
      label: '第二步（1/2）',
      messages: [],
    },
    { index: 6, messages: [{ role: 'reasoning', text: 'Inspecting step render info' }], thinkingDurationSec: 20.4 },
  ];

  const summary = summarizeProcessGroup(steps);
  assert.equal(summary.focus, '升级前端过程轨与中文步骤清单');
  assert.equal(summary.checklist.length, 2);
  assert.equal(summary.checklistDone, 1);
  assert.deepEqual(summary.detailSteps.map((s) => s.index), [3, 6]);
  assert.equal(summary.visibleStepCount, 2);

  const preview = processPreview(steps, 3);
  assert.deepEqual(preview, [
    { id: '3', label: '运行 · 检查目录结构' },
    { id: '6', label: '思考 20秒 · Inspecting step render info' },
  ]);

  assert.equal(formatThinkingDuration(0.4), '1秒');
  assert.equal(formatThinkingDuration(20.4), '20秒');
  assert.equal(formatThinkingDuration(75), '1分15秒');
  assert.equal(formatThinkingDuration(null), '');
});
