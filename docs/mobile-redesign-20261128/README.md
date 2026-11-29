# 手机端 v2 重设计 · 资料包

| 文件 | 用途 |
|---|---|
| [IMPLEMENTATION.md](./IMPLEMENTATION.md) | **施工规格（从这里开始）**：硬约束、决策、P0–P5 分期、组件与逐页改法、功能保真清单、风险 |
| [v2-mockup.html](./v2-mockup.html) | 视觉基准：六屏 × 黑夜 / Claude / Gemini 三主题，浏览器直接打开 |
| [reference/themes.css](./reference/themes.css) | 三套主题 token 的参考实现，可直接复制进 `apps/web/src/styles/themes.css` |
| [mockup.html](./mockup.html) | 第一版样稿，已作废，仅作历史对照 |

## 交给 Gemini 的开场指令（可直接粘贴）

```text
你接手本仓库的手机端前端重设计。
1. 先完整阅读 docs/mobile-redesign-20261128/IMPLEMENTATION.md，用浏览器打开同目录的 v2-mockup.html 对照。
2. 严格按第 0 节的硬约束执行：只改表现层，不动接口、路由、queryKey、业务 localStorage 键和 commandId 语义；字体只用系统字体。
3. 先做第 0.2 节的分支和备份。工作区里已有其他未提交改动，不要回退或覆盖。
4. 按 P0 → P5 顺序施工，每期结束：运行 pnpm --filter @fangcun/web check 和 test，在 360/390/412 宽 × 三套主题下截图，与样稿对照，逐条勾选第 8 节的功能保真清单，然后单独提交并汇报。
5. 遇到规格与实际代码不一致（行号偏移、类名不同、某个字段不存在）时，以实际代码为准，保持功能不变，并在汇报中写明偏差和你的处理方式；不要为了贴合样稿去新造数据或新增接口。
现在从 P0 开始。
```
