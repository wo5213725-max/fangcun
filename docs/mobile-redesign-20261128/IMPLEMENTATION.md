# Fangcun 手机端 v2 重设计 · 实施规格（交接文档）

> 本文是交给实现模型（Gemini）的完整施工说明，按顺序执行即可。
> 视觉基准：[v2-mockup.html](./v2-mockup.html)（六屏 × 三主题）。主题 token 参考实现：[reference/themes.css](./reference/themes.css)。
> 第一版样稿 [mockup.html](./mockup.html) 已作废，只作历史对照，**不要按它实现**。

---

## 0. 接手须知（先读完再动手）

### 0.1 硬约束

1. **只改表现层。** 不改 Gateway 接口、请求参数、路由路径、TanStack Query 的 queryKey、localStorage 中的业务键（草稿、折叠状态、答案、排队等），也不改写操作的 `commandId` 生成与重试语义。
2. **功能一个都不能少。** 第 8 节的功能保真清单逐条验收。现有 `aria-label`、`role="status"` / `role="alert"`、禁用条件必须原样保留；文案可以改短，但语义不能变。
3. **字体只用系统字体。** 不打包、不下载任何字体文件，不引用 Google Fonts。字体栈见 `reference/themes.css`。
4. **桌面宽屏布局（≥901px 三栏）不重做。** 只接入新 token，保证三套主题下可读、无错色。
5. **最小字号 12px，最小触控尺寸 44×44px。** 次要文字一律用 `--ink-3`（已按约 4.5:1 对比度校准），不要另造更浅的灰。
6. **每期单独提交、单独验收**，不要一次性改完所有页面。
7. **DSH 页面不在范围内**：它是 iframe 或 Android 原生第二个 WebView。

### 0.2 开工前

`apps/web/src` 和 Android 源码当前都有大量**未提交改动**，属于其他进行中的工作，不要覆盖或回退。

```powershell
cd <repo-root>
git status --short                     # 先确认未提交改动，必要时请用户先提交
git switch -c redesign/mobile-v2       # 在新分支上施工
$bk = ".runtime\mobile-v2-backup-$(Get-Date -Format yyyyMMdd-HHmm)"
New-Item -ItemType Directory $bk | Out-Null
Copy-Item apps\web\src $bk\web-src -Recurse
Copy-Item apps\android\app\src\main $bk\android-main -Recurse
```

### 0.3 常用命令

```powershell
pnpm --filter @fangcun/web check      # TypeScript
pnpm --filter @fangcun/web test       # lib 单测（不得新增失败）
pnpm --filter @fangcun/web dev        # 本地开发，演示模式：/antigravity?demo=1、/threads?demo=1
# 手机外框预览：任意路径加 ?preview=phone，例如 /threads?demo=1&preview=phone
pnpm --filter @fangcun/web build:android-assets   # 生成 APK 内置网页资源
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-android.ps1 -Configuration Debug
```

> 演示模式下反重力页只显示“连接电脑”占位（[AntigravityPage.tsx L85](../../apps/web/src/AntigravityPage.tsx#L85)）。P1 需要给演示模式补一组假数据（见 §7.1），否则无法离线验收首页。

---

## 1. 目标与范围

| 范围内 | 范围外 |
|---|---|
| 三套主题（黑夜 / Claude / Gemini）及旧主题迁移 | Gateway、API、数据结构 |
| 手机端（<901px 及 Android 外壳）全部页面重做 | 桌面三栏布局重排 |
| 底部导航改为悬浮坞 | DSH 内部界面 |
| 反重力首页、会话、新建、用量、提问 | 新功能（如显示“最近一步内容”需要新接口，不做） |
| Codex 线程列表与详情、待办、设置、配对、文件预览顶栏 | 字体文件打包 |
| Android 外壳：状态栏图标颜色与窗口底色跟随主题，并上报系统深色 | 其他原生功能 |

---

## 2. 已定决策

| # | 决策 | 结论 |
|---|---|---|
| D1 | 主题 | `midnight`（黑夜）、`claude`、`gemini` 三套 |
| D2 | 字体 | 系统字体。Claude 主题的标题与**助手回复正文**用系统衬线体（Android 为 Noto Serif CJK）；用户消息、按钮、表单、元信息一律无衬线 |
| D3 | 自动入夜 | 设置项“入夜自动切到黑夜”：开启时，系统处于深色模式即显示黑夜主题，回到浅色后恢复用户选的主题 |
| D4 | 新安装默认 | `claude` + 自动入夜开启 |
| D5 | 旧值迁移 | `reading→claude`，`light→gemini`，`dark→midnight`，`system→gemini + 自动入夜开启` |
| D6 | 首页 | 驾驶舱结构：问候、运行主卡、等待叠卡、全部会话 |
| D7 | 导航 | 悬浮坞：反重力 / Codex / ＋ / DSH / 设置。会话详情页隐藏悬浮坞（与现状一致） |
| D8 | ＋ 球行为 | 在 Codex 路由（`/threads`）下打开 Codex 新建；其他路由打开反重力新建页 |
| D9 | 品牌记号 | 黑夜用发光点，Claude 用 12 辐放射星，Gemini 用渐变四芒星。均为自绘 SVG，见 §6.1 |
| D10 | 运行主卡元信息 | 只用列表接口已有字段：步数、项目名、更新时间。**不显示模型**（列表接口里没有，样稿中的模型名以此为准修正） |

---

## 3. 文件结构

```
apps/web/src/
  styles/
    themes.css            ← 新增：从 docs/.../reference/themes.css 复制
    mobile-v2.css         ← 新增：v2 手机端组件样式（全部挂在 .m2 根类下）
  styles.css              ← 现有：逐步删掉被 v2 取代的手机端规则和旧主题块
  ui/                     ← 新增目录：纯展示组件，不发请求、不碰 queryClient
    BrandMark.tsx         ← 品牌记号与运行记号
    Dock.tsx              ← 悬浮坞（取代 MobileTabs）
    StatusCapsule.tsx     ← 会话页顶部胶囊 + 上下文圆环
    ProcessRail.tsx       ← 过程时间轨道（包装现有 Fold 的展开状态）
    BottomSheet.tsx       ← 通用底部面板（拖拽把手、遮罩、Esc 关闭、焦点陷阱）
    SegBar.tsx            ← 20 段电量条
    Gauge.tsx             ← 半圆仪表盘
    ThemePicker.tsx       ← 三主题缩略预览选择
    Avatar.tsx            ← 项目首字头像（颜色由名称哈希决定）
  lib/
    appearance.ts         ← 新增：主题类型、迁移、解析与系统深色监听（附单测 appearance.test.ts）
  App.tsx / AntigravityPage.tsx   ← 只替换 JSX 结构与 className，业务逻辑不动
```

**原则：** `ui/` 里的组件只接收 props；所有 `useQuery`、`useMutation`、`request()` 调用保留在原来的组件里。`mobile-v2.css` 的选择器统一以 `.m2` 开头。`.m2` 类挂在 `LiveApp` / `DemoApp` 的根 `div.app-shell` 上，且只在 `useWideDesktopViewport()` 为 false 时添加，从结构上隔离桌面布局。

`main.tsx` 的 import 顺序：

```ts
import "./styles/themes.css";
import "./styles.css";
import "./styles/mobile-v2.css";
```

---

## 4. P0 · 主题系统

### 4.1 `lib/appearance.ts`

```ts
export type ThemeName = "midnight" | "claude" | "gemini";
export type DensityMode = "comfortable" | "compact";
export const THEME_KEY = "fangcun.theme.v3";
export const AUTO_NIGHT_KEY = "fangcun.auto-night.v1";
export const LEGACY_THEME_KEY = "fangcun.theme.v2";   // 旧值：system|light|dark|reading
const THEMES: readonly ThemeName[] = ["midnight", "claude", "gemini"];

export function loadThemeChoice(storage: Pick<Storage, "getItem">): { theme: ThemeName; autoNight: boolean } {
  const saved = storage.getItem(THEME_KEY);
  if (saved && (THEMES as readonly string[]).includes(saved)) {
    return { theme: saved as ThemeName, autoNight: storage.getItem(AUTO_NIGHT_KEY) !== "0" };
  }
  switch (storage.getItem(LEGACY_THEME_KEY)) {
    case "reading": return { theme: "claude", autoNight: false };
    case "light":   return { theme: "gemini", autoNight: false };
    case "dark":    return { theme: "midnight", autoNight: false };
    case "system":  return { theme: "gemini", autoNight: true };
    default:        return { theme: "claude", autoNight: true };   // D4
  }
}

export function resolveTheme(theme: ThemeName, autoNight: boolean, systemNight: boolean): ThemeName {
  return autoNight && systemNight ? "midnight" : theme;
}
```

单测 `appearance.test.ts` 至少覆盖：四个旧值的迁移、无任何存储时的默认值、存储了非法 v3 值时回退、`resolveTheme` 的四种组合。

### 4.2 系统深色的判定（重要）

Android 外壳的 `targetSdk = 36`，应用主题是 `Theme.Material.Light`。从 API 33 起，WebView 中的 `prefers-color-scheme` 跟随应用主题而不是系统设置，**在 App 里它永远是 light**，所以不能只依赖媒体查询。判定顺序：

1. 如果 `window.FangcunAndroidAppearance?.isSystemNight` 存在，以它的返回值为准（§4.5 新增）。
2. 否则使用 `matchMedia("(prefers-color-scheme: dark)")`，并监听 `change` 事件。

Android 切换系统深色时，Activity 会重建（Manifest 的 `configChanges` 不含 `uiMode`），页面重新加载后会重新读取，不需要额外推送。

### 4.3 改造 `useAppearance`（[App.tsx L144-L175](../../apps/web/src/App.tsx#L144-L175)）

- `ThemeMode` 类型（[L66](../../apps/web/src/App.tsx#L66)）替换为 `ThemeName`，`AppearanceState` 增加 `autoNight`、`setAutoNight`、`resolvedTheme`。
- 写入 `document.documentElement.dataset.theme = resolvedTheme`，同时写 `dataset.themeChoice = theme`（调试用）。
- `<meta name="theme-color">` 的取值从 `--canvas` 改为 `getComputedStyle(root).getPropertyValue("--bg")`。
- 新值写入 `THEME_KEY` / `AUTO_NIGHT_KEY`。**不要删除旧键**，便于回滚。
- 每次 `resolvedTheme` 变化时调用 Android 桥（§4.5）：

```ts
const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
window.FangcunAndroidAppearance?.setSystemBars(resolvedTheme !== "midnight", bg);
```

### 4.4 首帧主题（`index.html` + `main.tsx`）

不能用内联脚本：Gateway 的 CSP 是 `script-src 'self'`（[server.ts L139](../../apps/gateway/src/server.ts#L139)），不要为此改 CSP。也不能放在 `public/` 下：Android 资源构建设置了 `publicDir: false`（[vite.config.ts](../../apps/web/vite.config.ts)），文件不会被打进 APK。做法如下：

1. `index.html`：把 `<html data-theme="reading">` 改为 `data-theme="claude"`。
2. `lib/appearance.ts` 导出 `bootTheme()`，在 [main.tsx](../../apps/web/src/main.tsx) 的模块顶层、`start()` 之前**同步调用**。`#root` 在 React 渲染前是空的，所以只需要页面底色正确。

```ts
export function systemNight(): boolean {
  const bridge = window.FangcunAndroidAppearance;
  if (bridge?.isSystemNight) { try { return bridge.isSystemNight(); } catch { /* 回退 */ } }
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
}
export function bootTheme(): void {
  try {
    const { theme, autoNight } = loadThemeChoice(localStorage);
    document.documentElement.dataset.theme = resolveTheme(theme, autoNight, systemNight());
  } catch { /* localStorage 不可用时保留 index.html 的默认值 */ }
}
```

3. **App 内首帧不闪白由原生负责**：`setSystemBars` 收到颜色后，把颜色和图标深浅写入 SharedPreferences；`createViews()` 启动时先读出来，同时用于 `rootView.setBackgroundColor(...)` 和 `webView.setBackgroundColor(...)`（WebView 默认是白底），没有记录时保持现状。详见 §4.5。

### 4.5 Android 外壳：主题桥（版本升到 1.7.0 / versionCode 40）

现状问题：

- [MainActivity.java L2050-L2068](../../apps/android/app/src/main/java/com/mioda/fangcun/MainActivity.java#L2050-L2068) 中状态栏图标颜色只看系统深色。黑夜主题配系统浅色时，深色图标画在纯黑背景上，看不见；Claude / Gemini 主题配系统深色时则相反。
- [L205](../../apps/android/app/src/main/java/com/mioda/fangcun/MainActivity.java#L205) 根视图写死白色，黑夜主题下切页和弹出键盘时会闪白边。

新增 JS 接口，注册在 [L337-L346](../../apps/android/app/src/main/java/com/mioda/fangcun/MainActivity.java#L337-L346) 一组接口之后：

```java
webView.addJavascriptInterface(new AppearanceBridge(), "FangcunAndroidAppearance");

private Boolean webDarkIcons = null;   // null = 尚未收到网页主题，沿用系统判定

private final class AppearanceBridge {
    @JavascriptInterface
    public boolean isSystemNight() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
    }

    @JavascriptInterface
    public void setSystemBars(boolean darkIcons, String background) {
        final int color;
        try {
            if (background == null || !background.trim().matches("#[0-9A-Fa-f]{6}")) return;
            color = Color.parseColor(background.trim());
        } catch (IllegalArgumentException ignored) { return; }
        runOnUiThread(() -> {
            if (activityDestroyed) return;
            webDarkIcons = darkIcons;
            if (rootView != null) rootView.setBackgroundColor(color);
            configureEdgeToEdge();
        });
    }
}
```

持久化与启动：`setSystemBars` 在 UI 线程里同时执行 `getPreferences().edit().putInt("web_bg", color).putBoolean("web_dark_icons", darkIcons).apply()` 和 `webView.setBackgroundColor(color)`。`createViews()` 中把 [L205](../../apps/android/app/src/main/java/com/mioda/fangcun/MainActivity.java#L205) 的 `Color.WHITE` 改为 `getPreferences().getInt("web_bg", Color.WHITE)`，WebView 创建后同样 `setBackgroundColor`；`webDarkIcons` 的初值也从偏好中恢复（键不存在时保持 `null`）。

同时修改 `configureEdgeToEdge()`：把 `boolean light = ...系统判定...` 改为 `boolean light = webDarkIcons != null ? webDarkIcons : (系统判定);`。DSH 视图选中时仍按系统判定，因为 DSH 页面不属于本主题系统：可在 `selectProvider(true)` 时临时置 `webDarkIcons = null` 再调用 `configureEdgeToEdge()`，切回时由网页再次上报。

在 [vite-env.d.ts](../../apps/web/src/vite-env.d.ts) 的 `interface Window` 中补充：

```ts
FangcunAndroidAppearance?: {
  isSystemNight(): boolean;
  setSystemBars(darkIcons: boolean, background: string): void;
};
```

所有调用都必须用可选链 `?.`，以兼容旧版 APK 和普通浏览器。

### 4.6 删除旧主题样式

在 [styles.css](../../apps/web/src/styles.css) 中：

- 删除 `:root[data-theme="dark"]`（L933-L970）、`@media (prefers-color-scheme: dark) :root[data-theme="system"]…`（L972-L1011）、`:root[data-theme="reading"]…`（L1207-L1246）整块。阅读主题中的排版加大（L1229-L1236）并入 Claude 主题的阅读规则，见 §6.7。
- `:root` 中的旧色值（L6-L30）删除，由 `themes.css` 的别名段接管。
- 共有 173 处硬编码颜色。P0 只处理**手机端可见**的那部分（`.brand-mark`、`.new-thread-button`、`.approval-card`、`.pair-page`、`.mobile-tabs` 等），一律改成 token；桌面端的硬编码颜色在 P5 清理。

### P0 验收

- 三套主题下，`/antigravity`、`/threads`、`/settings` 无任何错色或不可读文字（旧页面结构此时尚未改，只看颜色）。
- 刷新页面首帧不闪旧主题。
- 旧值迁移单测通过，`check` 和 `test` 全过。
- Android（新 APK）：黑夜主题配系统浅色时，状态栏图标为白色；Claude 主题配系统深色时为深色；黑夜主题下弹出键盘不闪白。

---

## 5. 全局骨架

### 5.1 手机端根类 `.m2`

- `LiveApp`（[App.tsx L228-L264](../../apps/web/src/App.tsx#L228-L264)）和 `DemoApp`（[L276-L305](../../apps/web/src/App.tsx#L276-L305)）的根 `div.app-shell`：当 `useWideDesktopViewport()` 为 false 时追加类名 `m2`。`DemoApp` 目前没有调用这个 hook，需要补上。
- `.m2 .main-stage` 的背景为 `var(--deco), var(--bg)`。列表类页面底部留白为 `calc(var(--dock-h) + var(--dock-gap) + var(--app-safe-bottom) + 16px)`；详情页（`MainStage` 的 `is-thread-detail`）不留坞的位置。
- 顶部安全区继续使用现有的 `--app-safe-top`（由原生通过 `--native-safe-top` 注入，[styles.css L2](../../apps/web/src/styles.css#L2)）。

### 5.2 悬浮坞（取代 `MobileTabs`，[App.tsx L1963-L1982](../../apps/web/src/App.tsx#L1963-L1982)）

- 新组件 `ui/Dock.tsx`。**完整保留**现有的路由隐藏正则、`demo` 后缀、`androidDemo` 原生跳转、DSH 外链逻辑和 `pendingCount` 角标。
- 顺序：反重力 → Codex → ＋ 球 → DSH → 设置（共 5 列，中间列 76px）。
- ＋ 球是一个 `<button aria-label="新建会话">`。点击时：当前路径以 `/threads` 开头则 `navigate("/threads?new=1")`，否则 `navigate("/antigravity?new=1")`，演示模式保留 `demo=1`。
  - `AntigravityPage` 列表页读到 `new=1` 时执行与现有“新建”按钮相同的逻辑（`setCreateProject(null); setCreateSource(""); setCreating(true)`），然后用 `navigate(..., { replace: true })` 去掉这个参数。
  - `LiveThreadIndex` 读到 `new=1` 时打开它现有的新建流程，同样去掉参数。
  - 这样不需要把新建状态提升到 `LiveApp`。
- 视觉对应 `v2-mockup.html` 的 `.dock` / `.orb`：玻璃底、选中项着色并带下方小圆点、待办角标、＋ 球使用 `--brand` 和 `--orb-shadow`，形状用 `--orb-radius`（Claude 为方圆，其余为圆）。
- `backdrop-filter` 必须写在 `@supports (backdrop-filter: blur(1px))` 里，不支持时退回 `background: var(--card)`。

### 5.3 页面大标题头（取代 `MobileHeader`，[App.tsx L1932-L1934](../../apps/web/src/App.tsx#L1932-L1934)）

结构：第一行左边是日期或小标签（黑夜主题用等宽大写），右边是 42px 圆形图标按钮；下面是 32–34px 的大标题，字体用 `--font-display`、字重用 `--display-weight`。Gemini 的大标题用 `--brand` 渐变文字填充，同时必须写回退色 `color: var(--ink)`，以防 `background-clip: text` 不生效。

### 5.4 动效

- 只用这几种：运行记号旋转或脉冲、流光文字、波形条、面板滑入（`--dur`，240ms）、按压缩放（`transform: scale(.97)`，`--dur-fast`）。
- 列表进详情可以用 `document.startViewTransition`，必须先判断 API 是否存在，并且只用于路由切换。`prefers-reduced-motion` 下全部停用。

---

## 6. 组件规格（`ui/`）

### 6.1 `BrandMark` / `RunGlyph`

两个组件各自输出全部主题的 SVG，由 CSS 按 `data-theme` 决定显示哪一个。一律加 `aria-hidden="true"`。

- 放射星：12 根辐条，长短交替。直接复制 `v2-mockup.html` 中的 `symbol#burst`，描边色 `currentColor`，Claude 主题下为 `--accent`。
- 四芒星：复制 `symbol#spark4`，填充引用渐变 `#m2-gemini-grad`。
- **SVG 渐变定义只在文档里放一次**：在 App 根部渲染一个隐藏的 `<svg width="0" height="0" aria-hidden>`，里面定义 `<linearGradient id="m2-gemini-grad">` 和 `<linearGradient id="m2-gemini-arc">`。不要在每个实例里重复定义同一个 id。
- 黑夜主题不用 SVG：`::before` 画一个 10px 白点，外加冷蓝光晕。
- `RunGlyph`：黑夜是脉冲点，Claude 是旋转的放射星（3.2s 一圈），Gemini 是渐变圆环（1.1s 一圈）中间放一颗小四芒星。

### 6.2 `Avatar`

- 输入 `name`（优先项目名，没有项目名就用会话标题）和 `state`（`running` / `waiting` / `idle`）。
- 显示 `name` 的第一个字符（用 `Array.from(name.trim())[0]`，避免把代理对字符劈成两半），白字。
- 底色：对 `name` 做简单哈希后取模 8，从这组颜色里选：`#6E7BF2 #3E8E7E #C77D4E #8C6BC4 #B5587A #4F8FC0 #7A8B3A #58595F`。这 8 个颜色上的白字对比度都 ≥3:1，用于 18px 粗体可以接受。
- 右下角状态点：运行中用 `--accent`，等待用 `--wait`，空闲不显示。
- 形状：Gemini 为圆形，其余为 15px 圆角。颜色通过 React 的 `style` 属性写入 CSS 变量 `--av`。React 是通过 CSSOM 设置样式的，不受 CSP `style-src 'self'` 限制。

### 6.3 `StatusCapsule` + `ContextRing`

- 布局：`[返回 42px] [胶囊 1fr] [圆环 42px]`，固定在顶部，背景从 `var(--bg)` 向下渐隐为透明。
- 胶囊内容：`RunGlyph`（运行中）或琥珀点（等待）或灰点（空闲）、标题（单行省略）、副标题（状态 · 模型；读取出错时改为错误文案并用 `--danger-ink` 着色）。
- 点击胶囊打开**会话操作面板**（`BottomSheet`），收纳原来散落在页头和状态行的操作：刷新、打开官方云端台（有链接时）、新建会话（以当前会话为来源）、上下文与额度；Codex 会话额外有重命名、分支、复制 ID、归档 / 恢复，即原来的 ThreadActionSheet。
- `ContextRing`：接收 `percent: number | null`。`null` 时显示 `--`。用 SVG 圆环（r=11，周长 69.1）画进度，Gemini 主题用 `url(#m2-gemini-arc)` 描边。点击打开用量面板（§6.8）。
- 黑夜主题下胶囊带冷光描边，Gemini 主题下用渐变描边，Claude 主题是卡片底色加阴影。

### 6.4 `ProcessRail`

用于反重力的“思考与操作过程”分组（`group.kind === "process"`，[AntigravityPage.tsx L462-L471](../../apps/web/src/AntigravityPage.tsx#L462-L471)）和 Codex 的 `TimelineActivityGroup`（[App.tsx L1464](../../apps/web/src/App.tsx#L1464)）。

- **折叠态**：标题行（`思考与操作 · N 步` + 右侧“展开全部”），下面是最近 3 个节点组成的竖向轨道。已完成的节点为实心灰点；如果这一组是时间线最后一组且会话正在运行，最后一个节点用强调色脉冲加流光文字。
- **展开态**：原样渲染现有的子内容（`StepView` 列表或 Codex 活动项）。
- 折叠状态继续使用 `Fold` 组件里原有的 `useSaved("fold." + storageId)` 键，**不能改键名**，否则用户已经保存的开合状态会失效。
- 节点文字由纯函数 `processPreview(steps)` 生成，放进 `lib/antigravity-process.ts` 并写单测：
  1. 有 `step.label` 时用它；
  2. 否则取第一条 tool 或 reasoning 消息的第一行非空文本，去掉 Markdown 符号，截断到 40 字；
  3. 都没有时用“操作已记录”。
  路径、文件名用等宽字体显示。
- Codex 活动组的节点文字使用每个活动项现有的标题字段（实现前先读 `TimelineActivityGroup`，用它当前显示的标题，不要新造字段）。

### 6.5 `FloatingComposer`（反重力与 Codex 共用的样式）

反重力的 `.ag-composer`（[AntigravityPage.tsx L494-L516](../../apps/web/src/AntigravityPage.tsx#L494-L516)）只调整 DOM 顺序和类名，事件处理和禁用条件逐字保留：

```
form.m2-composer
  ├─ div.m2-composer-hint      ← 条件显示：排队提示 / 已提交同步中 / 已选附件数（原 L512 的 small）
  ├─ p[role=alert|status]      ← 原 L496–L499 的错误、未确认、不可发送提示，原样保留
  ├─ div.attachment-strip      ← 原 L500
  ├─ textarea                  ← 原 L501，事件和占位文案不变
  └─ div.m2-composer-row
       ├─ input[type=file hidden] + 附件按钮（圆形 38px）
       ├─ label.m2-model-chip  ← 标签外观；原 <select> 绝对定位覆盖整个标签、opacity:0，点击时弹出系统原生选择器
       ├─ span.sp
       ├─ 停止按钮（运行中才显示，圆形 38px，红色方块图标，aria-label 保持“停止当前回复”）
       └─ 发送按钮（type=submit；空闲时只有向上箭头图标，文字放进 .sr-only“发送”；忙时显示“排队”；提交中显示“提交中”）
```

- 默认的说明文字（“草稿自动保存 · 与电脑窗口实时双向同步”等）只在输入框获得焦点时显示在提示行，平时隐藏，减少噪音。
- 定位：详情页不显示坞，因此改为 `position: fixed; left: 10px; right: 10px; bottom: calc(12px + var(--app-safe-bottom))`。原规则 `bottom: calc(69px + …)`（[styles.css L1063](../../apps/web/src/styles.css#L1063)）要删除。
- 用 `ResizeObserver` 观察输入框高度，写入父级 `.ag-conversation` 的 CSS 变量 `--composer-h`。时间线底部留白设为 `calc(var(--composer-h) + 24px)`。**不要写死高度。**
- 外观：圆角 30px（Claude 24px，Gemini 32px，Gemini 底色用 `#F0F4F9`）。发送按钮使用 `--brand` 背景，Claude 主题为 13px 圆角方块。
- Codex 的 `.composer` 与 `ModelPicker`（[App.tsx L313](../../apps/web/src/App.tsx#L313)）使用同一套类名。ModelPicker 若是自定义面板，就换成 `BottomSheet` 外观，选项逻辑不变。

### 6.6 `DecisionSheet`（提问）

反重力的 `QuestionCard`（[AntigravityPage.tsx L657-L674](../../apps/web/src/AntigravityPage.tsx#L657-L674)）：

- 时间线中保留一张**紧凑提示卡**：琥珀色边框，文字“反重力需要你决定 · 点此回答”，点击打开面板。
- 每个待回答项（键为 `trajectoryId:index`）在**首次出现时自动打开一次面板**。用户关掉后，把这个键记进 `sessionStorage`，不再自动弹出；之后可以从提示卡或胶囊再次打开。
- 面板内放原来的 `<form>`：提交、`answers` 的 `useSaved` 键、`uncertain` 逻辑、禁用条件全部不变。
  - 问题标题用 `--font-display`，约 25px。
  - 每个选项是 `<label class="m2-option">`，里面包含原来的 `<input type=radio|checkbox>`（视觉隐藏但保留可访问性）、键位徽标（A、B、C… 由选项序号生成；多选题的徽标是方形）和选项文字。选中态由 `:has(input:checked)` 驱动；Android WebView 若不支持 `:has`，就由 React 根据选中状态加 `.is-on` 类。
  - 补充回答的文本框、错误信息、云端台链接、“结果尚未确认”提示原样保留。
  - 提交按钮使用 `--go` / `--go-ink`，高 56px。
- 非 askQuestion 类型的待处理项（“请在电脑端处理这个请求”）保持为时间线内的提示卡，不弹面板。
- Codex 的 `LivePendingCard`、`AsyncQuestionAnswerSheet`（[App.tsx L1109-L1180](../../apps/web/src/App.tsx#L1109-L1180)）沿用同样的选项和按钮样式。**审批类的批准和拒绝按钮保持现有的分隔方式，不能相邻放置**（FRONTEND_ARCHITECTURE 第 5 节的要求）。

### 6.7 消息与阅读排版

- 用户消息：右对齐气泡，背景 `--user-bg`，圆角 `--r-bubble`，16px，行高 1.6，字体始终为无衬线。
- 助手消息：没有气泡，头部为 `BrandMark` + “反重力” + 复制按钮。正文字体 `--font-read`，16.5px，行高 1.8；Claude 主题 17px，行高 1.85。段落间距 0.7em，`h1`–`h3` 分别为 1.3、1.2、1.1em。
- 代码和 `pre` 使用 `--font-mono`，13–14px，底色 `--fill`，圆角 8px，`pre` 横向滚动。
- 图片卡、文件卡统一用 16px 圆角卡片，文件图标放在带色块的小方块里。
- `data-density="compact"` 时，消息间距和列表行高各减约 25%。

### 6.8 用量面板（`UsagePanel` → 全高 `BottomSheet`）

`UsagePanel`（[AntigravityPage.tsx L118-L150](../../apps/web/src/AntigravityPage.tsx#L118-L150)）当前是 `<details>`，`open` 控制是否带 `quota=1` 查询。改造方式：

- 把 `open` 改为由面板的开合驱动（由胶囊右侧的圆环打开），queryKey 和 URL 不变。
- 内容：`Gauge`（半圆，上下文占比，大字百分比加 `used / limit tokens`）→ 四宫格（模型调用、输入、输出、缓存读取；缓存写入作为第五格或放入备注）→ 每个额度组一张卡片，5 小时和周额度各一行 `SegBar`（20 段，剩余比例 <40% 时转 `--wait`）→ 原有说明文字全部保留。
- “重置：时间”放在每行下方，用小号次要文字。
- 原来那些“未获取 / 暂不可用 / 读取中…”的状态文字全部保留，只换样式。
- Codex 的 `UsageSheet`（[App.tsx L344-L387](../../apps/web/src/App.tsx#L344-L387)）、`UsageLimitCard`、`UsageWindowRow` 换成同样的外观。

> 样稿中第 05 屏画成了独立页面。实现时用全高面板，以免新增路由打破 `MainStage` 的详情页判定（`/^\/(threads|antigravity)\/[^/]+$/`）。

### 6.9 `BottomSheet`

属性：`open`、`onClose`、`title?`、`tall?`、`children`。行为要求：

- `role="dialog"` + `aria-modal="true"`；点击遮罩、按 Esc 都会关闭（`busy` 时由调用方阻止关闭）。
- 打开时焦点移到第一个可聚焦元素，关闭后把焦点还给触发元素。
- 最大高度 `88dvh`（`tall` 时为 `94dvh`），内容区内部滚动；顶部有拖拽把手（只作视觉提示，下拉关闭可选做）；底部留白 `calc(24px + var(--app-safe-bottom))`。
- 遮罩 `--scrim` 加 3px 模糊；面板背景 `--sheet`；黑夜主题的面板顶部有一条 1px 高光线。
- 现有的 `.sheet-layer` / `.action-sheet` / `.ag-dialog-backdrop` 统一迁移到这个组件，或复用它的类名。

### 6.10 `ThemePicker`

取代 `AppearanceSettings`（[App.tsx L1830-L1838](../../apps/web/src/App.tsx#L1830-L1838)）：

- 三张缩略预览卡组成 `role="radiogroup"`，每张卡是 `role="radio"` + `aria-checked`，卡内是静态的迷你界面（样式见样稿 `.tpc`）。选中时卡片带 2.5px 强调色描边，标签文字加深。
- 下方是“入夜自动切到黑夜”开关，`<button role="switch" aria-checked>`；副标题“跟随系统深色模式”。当前主题就是黑夜时，这个开关置灰并说明“当前已是黑夜主题”。
- 信息密度分段控件（舒适 / 紧凑）保留，逻辑不变。

---

## 7. 逐页改造

每页都按“先读源码 → 只改 JSX 结构和类名 → 对照样稿 → 跑验收”的顺序进行。下文的行号以本文写作时（2026-11-28）的代码为准，如有偏移，按函数名查找。

### 7.1 反重力首页（`AntigravityPage` 列表分支，[L76-L105](../../apps/web/src/AntigravityPage.tsx#L76-L105)）｜样稿 01

自上而下：

1. **头部**：左边是日期（`11月28日 · 周六`，按 `zh-CN` 格式化）；右边两个圆按钮：搜索（点开后在下方展开现有的搜索框，`search` 有值时保持展开）和官方云端台（有 `officialUrl` 时才显示）。原来的“新建”按钮去掉，由坞中央的 ＋ 球取代。
2. **问候大标题**（三套主题的文案不同，由 CSS 用 `.only-midnight` / `.only-claude` / `.only-gemini` 切换显示，或由 JS 按 `resolvedTheme` 选择）：
   - 黑夜：`{running.length} 个任务正在跑`，数字用渐变大字；没有运行任务时显示“一切就绪”。
   - Claude：按当前小时显示“早上好 / 下午好 / 晚上好”（5–11 点、11–18 点、其余时间）。
   - Gemini：“你好”。
   - **不显示用户名**：系统里没有这个数据。
3. **在线状态行**：绿点加现有的状态文案（原 L88 的三种文本，内容不变），右侧保留一个小号刷新按钮（`aria-label="刷新会话列表"`，`disabled={summaries.isFetching}`）。
4. **运行主卡**（`running.length > 0` 时显示）：取 `running[0]`，整卡是一个 `Link`，指向该会话。
   - 卡片头：`RunGlyph` + “正在工作” + 右侧数量徽标。
   - 标题；元信息 `第 {stepCount} 步 · {项目名} · {HH:mm} 更新`。项目名用 `conversationProject(item, conversations)?.name`，没有就省略这一段；**不显示模型**。
   - 装饰波形：36 根竖条，纯 CSS 动画，`aria-hidden`。
   - 底栏：`另 {n} 个：{running[1].title}`，右侧箭头。
   - 三套主题的卡面不同：黑夜是冷光玻璃，Claude 是陶土渐变整卡（白字）加缓慢旋转的放射星水印，Gemini 是白底渐变描边。
   - 没有运行任务时，换成一张紧凑卡：“没有正在运行的任务”。
5. **等待叠卡**（`waiting.length > 0` 时显示）：显示 `waiting[0]`，内容为琥珀图标、标题、“反重力在等你回复”（有草稿时追加“ · 有草稿”）和“去回复”按钮（`Link`）。`waiting.length > 1` 时，背后多叠两层卡片，并在标题后显示 `+{n-1}`。
6. **全部会话**：小标题右侧是子代理开关（保留原 `<input type="checkbox">`，外观做成开关，文字“子代理 {count}”）。下面是横向筛选标签：最近 / 项目 / 运行中 {n} / 等我 {n}，保留 `aria-pressed` 和 `role="group"`。
7. **列表**：`ConversationRow`（[L107-L110](../../apps/web/src/AntigravityPage.tsx#L107-L110)）改为 `Avatar` + 标题 + 时间，第二行是状态文字（运行中用强调色，等你回复用琥珀色）、步数、“子代理”、“有草稿”。“项目”模式下的项目卡片保留展开和项目内新建，外观对齐卡片样式。
8. 各类 `ag-notice` 提示改为圆角横幅，按类型着色（错误用 `--danger-soft`，同步中用 `--fill`）。

**演示数据**：演示模式目前只显示“连接电脑”占位（L85），首页无法离线验收。请在 `demo.ts` 中新增 `demoAntigravityConversations`（6 条，覆盖运行中 2 条、等待 1 条、空闲 3 条，含项目字段），演示模式下用它代替 `summaries.data?.conversations`，并且**不发任何请求**。演示模式下点进会话详情仍然显示占位卡。

### 7.2 反重力会话页（`ConversationView` 渲染部分，[L434-L517](../../apps/web/src/AntigravityPage.tsx#L434-L517)）｜样稿 02、03

- 详情页的页头（L77-L84）换成 `StatusCapsule`。返回按钮保持 `aria-label="返回反重力会话"`。
- 状态行 `ag-conversation-state`（L435）删除，内容并入胶囊：状态文字来自 `StatusBadge` 的同一套逻辑，模型来自 `snapshot.configuration.modelLabel`；刷新按钮移进胶囊的操作面板。
- `UsagePanel`（L436）从页面中移除，改由圆环打开（§6.8）。圆环百分比用 `context.used / context.limit`；用量查询的结果需要上提，或者让 `UsagePanel` 同时导出一个只读的 hook 供圆环使用，**不要重复发请求**。
- “上一条”按钮（L437-L440）改为胶囊下方居中的细长胶囊条，触发和禁用逻辑不变。
- 时间线滚动容器 `.ag-timeline`（L441）的 `ref`、`onScroll`、`onClickCapture` 以及 `data-timeline-anchor` 结构**一律不动**。滚动位置恢复依赖它们。只改样式和底部留白。
- “思考与操作过程”分组改用 `ProcessRail`；单独的“思考”“操作记录”折叠项改为紧凑的单行折叠（图标 + 文字 + 箭头）。
- 乐观发送的消息显示为用户气泡，透明度 .7，并带“已提交，等待同步”小字。
- `QuestionCard` 改为 `DecisionSheet`（§6.6）。
- `ag-working`（L474）改为 `RunGlyph` + 流光文字，保留 `role="status"` 和三种文案。
- 排队消息（L475-L490）改为虚线卡片，左侧时钟图标，右下角是“取消排队”文字按钮。
- “回到最新”（L493）改为输入框上方居中的悬浮胶囊。
- 输入框改为 `FloatingComposer`（§6.5）。

### 7.3 新建会话（`NewConversation`，[L520-L616](../../apps/web/src/AntigravityPage.tsx#L520-L616)）｜样稿 04

从居中弹窗改为全屏页面（`position: fixed; inset: 0; z-index` 高于坞），组件、props 和提交逻辑完全不变：

- 顶部：左边关闭按钮（`aria-label="关闭新建会话"`，`busy` 时禁用），中间“新会话”；`projectName` 存在时显示“在 {projectName} 中新建”。
- 引导大标题（三套主题文案不同）：黑夜“新任务，交给电脑去跑。”；Claude“今天想让反重力做点什么？”；Gemini“从哪里开始？”（渐变字）。副标题“在电脑上的工作区里开启，不带入旧会话的消息历史”（即原 L591 的说明）。
- 大输入框：原 textarea 和占位文案不变，最小高度 160px。底部工具行：附件按钮、模型标签（原 `<select>` 覆盖在标签上）、发送球（`type=submit`，禁用条件与原 L614 相同，`aria-label="创建并发送"`）。
- 工作区：小标题右侧显示附件上限说明。下面是横向滚动的卡片组，`role="radiogroup"`，每张卡里有一个视觉隐藏的 `<input type="radio" name="ag-workspace">`，`value` 为路径，`onChange` 调用原来的 `setWorkspaceChoice`。卡片内容为文件夹图标、文件夹名和完整路径（等宽字体、单行省略）。最后一张是“其他文件夹…”（值为 `__custom`），选中后在卡片组下方显示原来的路径输入框。工作区列表读取失败的提示（原 L592）保留。
- 附件条（原 L608）放在输入框下方。
- 原 L609 的“更多设置”`<details>` 保留，外观改为一行可展开的设置项。
- 状态和错误提示（原 L610-L613）放在输入框和工作区之间。

### 7.4 设置页（`LiveSettingsPage`，[App.tsx L1091-L1107](../../apps/web/src/App.tsx#L1091-L1107)）｜样稿 06

- 头部：小标签 `Fangcun · v{版本}`（Android 用 `androidVersionFromUserAgent`，其他环境省略版本号），大标题“设置”。
- **设备卡**：取代 `settings-hero`（原 `Brand` + `ConnectionPill`）。上半部分为品牌球、“Windows 工作站”、`本地 Gateway · 这台设备已配对` 和在线胶囊（来自 `hostConnection`）；下半部分两格，分别是“Windows 工作站”（已连接 / 正在重连 / 离线）和“Codex 后端”（兼容 · 可写 / 版本不兼容 / 未安装或未运行），数据与原 `SettingsRow` 完全相同。
- 主题：`ThemePicker`（§6.10）。
- 分组列表：待办（`PendingSettingsEntry`，琥珀数量徽标）、连接方式与地址（`AndroidGatewaySettingsLink`）、Android 更新（`AndroidAppUpdateSettings`，保留检查、下载、安装三种状态）、`DesktopHostSettings`（仅桌面环境显示）。
- 设备分组：“这台设备 · 已配对”；“退出并撤销此设备”做成整行红字按钮，与其他行之间留出距离；`logout.error` 的展示保留。
- 页脚说明原样保留。
- 演示版 `SettingsPage`（[L1646](../../apps/web/src/App.tsx#L1646)）同步改造，保留演示用的连接状态切换。

### 7.5 Codex 线程列表（`LiveThreadIndex`，[L586-L637](../../apps/web/src/App.tsx#L586-L637)，以及演示版 `ThreadIndex`，[L1308](../../apps/web/src/App.tsx#L1308)）

和反重力首页使用同一套结构：大标题“Codex”；`task-overview` / `status-summary` 换成运行主卡和等待叠卡（数据来源与现在的两块统计相同）；`mobile-search`、`mobile-filter-row`、`mobile-thread-list` 依次换成搜索、筛选标签、头像列表；`project-folder-*` 换成项目卡片；`load-more` 改为圆角按钮；`list-empty` 改为居中的空状态（`RunGlyph` 静止形态加文案）。

`NewThreadSheet`（[L479-L522](../../apps/web/src/App.tsx#L479-L522)）换成 `BottomSheet` 外观，项目、模型、推理强度、首条消息的逻辑不变。打开方式除了原入口，再加上坞的 `?new=1`（§5.2）。

### 7.6 Codex 线程详情（`LiveThreadPage`，[L659-L1037](../../apps/web/src/App.tsx#L659-L1037)，以及演示版 `ThreadPage`，[L1345](../../apps/web/src/App.tsx#L1345)）

| 现有类名 | v2 |
|---|---|
| `thread-header` / `thread-heading` / `ownership` | `StatusCapsule`：标题、状态 · 模型 · 推理强度，所有权标签放进副标题 |
| `usage-trigger` | `ContextRing` → 用量面板（`UsageSheet` 改为 §6.8 的外观） |
| `thread-more-button` / `thread-actions` / `action-sheet` / `rename-form` / `archive-sheet-action` | 点击胶囊打开的操作面板（`BottomSheet`），重命名表单在面板内 |
| `pending-trigger` | 胶囊右侧的琥珀小点，点击打开待办或决定面板 |
| `timeline` / `timeline-load-older` / `date-separator` | 时间线样式按 §6.7；“加载更早”为胶囊按钮；日期分隔线改为居中的小号文字 |
| `TimelineActivityGroup` | `ProcessRail` |
| `jump-latest` | 悬浮“回到最新”胶囊 |
| `composer` / `composer-actions` / `composer-mode` / `composer-settings` / `model-picker-trigger` / `send-button` / `stop-button` / `composer-error` / `composer-notice` / `queued-send` | `FloatingComposer` 的类名体系；模型与推理强度标签打开 `ModelPicker`（`BottomSheet` 外观） |

steer / start 两种发送、interrupt、`COMMAND_OUTCOME_UNKNOWN` 的处理流程，以及离线时禁用写操作，**全部不变**。

### 7.7 待办页（`LivePendingPage`，[L1075](../../apps/web/src/App.tsx#L1075)）

大标题“待办”，带返回按钮。每个待办是一张 `DecisionSheet` 风格的内联卡片（不弹面板）。空状态居中显示“暂无待处理”。

### 7.8 配对页（`PairPage`，[L1884-L1931](../../apps/web/src/App.tsx#L1884-L1931)）

- 全屏使用主题背景 `--deco`；居中放 72px 品牌球。
- 大标题“配对这台手机”；配对码输入框使用等宽字体，24px，加宽字间距。
- 设备名输入框、扫码按钮、安全说明、错误提示全部保留。
- 主按钮 `--go`，高 56px。
- 保留 `pair-*` 类名作为钩子，只改样式。

### 7.9 其他页面

- **文件预览**（`FilePreviewPage`）：顶栏改为玻璃底，左边是圆形返回按钮，中间是标题加大小 / 类型，右边是下载按钮；工具栏按钮改为圆角胶囊。图片、PDF、HTML 的查看区域不动。手机端高度公式（[styles.css L79](../../apps/web/src/styles.css#L79)）中的 `69px` 改为按坞的实际高度计算；预览页不显示坞时为 0。
- **加载 / 连接失败 / 离线**（`LoadingPage`、`ConnectionFailure`、`OfflineBanner`、`DesktopBootstrapRecovery`）：加载和失败页面居中显示 `RunGlyph` 和文案，重试按钮使用 `--go`；`OfflineBanner` 改为页头下方的琥珀色细长胶囊，保留 `role`。
- **图片灯箱**（`.image-lightbox`）：背景固定为 `rgba(0,0,0,.92)`，与主题无关；关闭按钮改为 48px 玻璃圆按钮。

---

## 8. 功能保真清单（每期结束逐条打勾）

**反重力**

- [ ] 列表：搜索（保存在本地）、四种筛选、子代理开关、项目折叠（保存在本地）、项目内新建、刷新、云端台链接、各种同步 / 错误 / 空状态提示
- [ ] 会话：上一条跳转、加载更早、加载中间历史、阅读位置恢复（进入文件预览再返回）、回到最新、复制消息、思考和操作折叠（保存在本地）、图片和文件卡片进入预览
- [ ] 发送：附件（最多 10 个，单个 25 MB，可移除）、模型选择、Ctrl/⌘+Enter、忙时排队、取消排队、排队状态待确认、停止、操作结果未确认时的“已核对”、`sendAvailable=false` 时的原因说明、模型列表读取失败后重试
- [ ] 提问：单选、多选、补充回答（保存在本地）、提交、结果未确认提示、云端台链接
- [ ] 新建：工作区、其他文件夹路径、模型、附件、设置来源、创建结果未确认、Esc 关闭、`busy` 时不可关闭
- [ ] 用量：上下文、累计用量、额度组、重置时间、自动刷新、失败重试

**Codex**

- [ ] 列表、筛选、项目分组、加载更多、新建（项目、模型、推理强度）
- [ ] 详情：重命名、分支、复制 ID、归档 / 恢复、刷新状态、steer、start、interrupt、附件、模型与推理强度、排队、用量、待办、历史问题回答
- [ ] 离线时：保留历史和草稿，禁用所有远端写操作

**全局**

- [ ] 坞：四个入口、DSH 外链 / 原生跳转、待办角标、＋ 新建（两种页面上下文）
- [ ] 设置：主题、自动入夜、密度、待办入口、连接地址（Android）、Android 更新、桌面主机设置、退出并撤销设备
- [ ] 配对：配对码、设备名、扫码、错误提示
- [ ] Android：系统返回键、状态栏图标颜色、软键盘弹出时输入框不被遮挡、通知点击进入会话

---

## 9. 分期与验收

| 期 | 内容 | 验收 |
|---|---|---|
| **P0** | §4 全部：`themes.css`、`appearance.ts` 加单测、`useAppearance`、首帧主题、Android 主题桥（1.7.0）、删除旧主题样式 | §4 末尾的 P0 验收 |
| **P1** | §5 骨架、坞、`BrandMark`、`Avatar`、`BottomSheet`、反重力首页（§7.1）及演示数据 | 演示模式下三套主题与样稿 01 一致；四种筛选的计数与旧版相同 |
| **P2** | 反重力会话页（§7.2）、`ProcessRail`、`FloatingComposer`、`DecisionSheet`、用量面板 | §8 反重力“会话 / 发送 / 提问 / 用量”四项全部通过；连真实 Gateway 各发一次普通消息、排队消息、停止 |
| **P3** | 新建会话（§7.3）、设置（§7.4）、配对（§7.8）、其他页面（§7.9） | §8 “新建”及全局项 |
| **P4** | Codex 列表、详情、待办（§7.5–§7.7） | §8 Codex 项全部通过 |
| **P5** | 清理：删除 `styles.css` 中所有被取代的手机端规则、旧 token 别名段（`themes.css` 末尾）、剩余硬编码颜色；检查桌面三栏在三套主题下的显示；更新 FRONTEND_ARCHITECTURE.md 的视觉系统一节和 README 的 Android 版本说明；发布 APK 1.7.0 | `check` / `test` 全过；`styles.css` 中不再出现 `data-theme="reading|dark|system|light"` |

**截图验收**：每期在 360×780、390×844、412×915 三个尺寸 × 三套主题下截图，与 `v2-mockup.html` 对照。实现截图放在 `.runtime/mobile-v2-shots/<期>/` 下。允许的差异只有：系统字体与样稿字体不同，以及 §10 列出的已知偏差。

**真机验收（P2、P4、P5 各一次）**：在 Android 真机上覆盖安装新 APK，检查软键盘、安全区、返回手势、状态栏图标、长列表滚动帧率（黑夜主题发光效果最多的页面）。

---

## 10. 风险与已知的坑

1. **`font-synthesis: none`**（[styles.css L5](../../apps/web/src/styles.css#L5)）：Android 系统衬线体通常只有 Regular 一个字重，这条规则会让 Claude 主题的标题没有粗体。`themes.css` 已为 Claude 主题打开 `font-synthesis: weight`，不要删掉。
2. **部分国产 ROM 没有 Noto Serif CJK**：这时中文会退回无衬线，属于可接受的降级，不要为此打包字体。
3. **App 内 `prefers-color-scheme` 永远是 light**：见 §4.2，必须走原生桥。
4. **CSP**：`script-src 'self'` 和 `style-src 'self'` 下，不能写内联 `<script>`，也不能注入 `<style>` 标签或在 HTML 字符串里写 `style="..."`。React 的 `style` 属性可以用。
5. **`backdrop-filter` 的性能**：只用在坞、胶囊、输入框和面板遮罩四处，并放在 `@supports` 里。黑夜主题的发光阴影在一屏内不要超过 4 个元素。长列表的行不要加阴影或模糊。
6. **滚动容器**：两套时间线的滚动容器、`ref` 和锚点属性决定阅读位置恢复，只能改样式，不要换元素类型，也不要再套一层滚动容器。
7. **高度**：Android 外壳已经用原生 padding 让出导航栏和软键盘（[MainActivity L470-L479](../../apps/android/app/src/main/java/com/mioda/fangcun/MainActivity.java#L470-L479)）。网页里不要再叠加 `100vh` 或原生底部变量；页面高度用 `100dvh` 或继承父级高度。
8. **渐变文字**：必须同时写 `color` 回退值；在 Windows 高对比度模式（`forced-colors: active`）下取消渐变。
9. **SVG 渐变的 id**：全局只定义一次（§6.1），否则同一页面里多个实例会互相覆盖。
10. **桌面 Tauri 壳**（`apps/desktop`）用的是同一份网页，会继承新主题。P5 必须在桌面窗口里检查三套主题。
11. **品牌近似**：放射星和四芒星是自绘的近似图形，仅限个人自用；如果将来对外分发，需要替换。

---

## 附录 A · 样稿类名 → 实现组件

| `v2-mockup.html` | 实现 |
|---|---|
| `.h-top` `.greet` `.live` | 大标题头（§5.3）与首页问候（§7.1） |
| `.hero` `.wave` `.hero-f` | 运行主卡 |
| `.stack` `.w-card` | 等待叠卡 |
| `.sh` `.fl` `.chip` | 小标题、筛选标签 |
| `.it` `.av` | 列表行、`Avatar` |
| `.dock` `.orb` | `Dock` |
| `.top2` `.capsule` `.ring` | `StatusCapsule`、`ContextRing` |
| `.ub` `.am` | 用户气泡、助手消息（§6.7） |
| `.rail` `.nodes` `.node` | `ProcessRail` |
| `.wk` `.shim` `.spin` `.mark` | 运行提示、流光文字、`RunGlyph`、`BrandMark` |
| `.qd` | 排队卡 |
| `.cp` `.mp` `.send` `.stop` | `FloatingComposer` |
| `.sheet` `.ask-*` `.op` `.wi` `.go` | `BottomSheet`、`DecisionSheet` |
| `.x-top` `.ng` `.big` `.ws` `.wsc` `.mset` | 新建会话页 |
| `.gauge` `.stats` `.qcard` `.segbar` | 用量面板、`Gauge`、`SegBar` |
| `.dev` `.tp` `.tpc` `.grp` `.sr` `.sw` | 设置页、`ThemePicker` |

样稿 CSS 可以直接移植：类名加 `m2-` 前缀，颜色和字体一律换成 `themes.css` 中的变量，样稿里的 `.t-m` / `.t-c` / `.t-g` 分别换成 `:root[data-theme="midnight|claude|gemini"]`。

## 附录 B · 样稿与实现的已知偏差

| 样稿 | 实现 | 原因 |
|---|---|---|
| 字体为 Inter、Google Sans、Noto Serif SC | Android 系统字体 | D2 |
| 05 用量是独立页面 | 全高底部面板 | 不新增路由（§6.8） |
| 静态画面 | 运行记号、波形、流光会动 | `prefers-reduced-motion` 时全部静止 |

> 样稿已按 D10 修正：运行主卡显示项目名而不是模型名，问候语和设备卡不再出现用户名。
