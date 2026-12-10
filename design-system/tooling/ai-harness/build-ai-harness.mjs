#!/usr/bin/env node
/**
 * OpenBitFun Design System — AI Harness Builder (build-ai-harness.mjs)
 * 从真实构建产物与元数据自动生成面向 Coding Agent 的轻量上下文包：
 *   - design-system/ai/catalog.json
 *   - design-system/ai/rules.compact.md
 *   - design-system/ai/bundles/<id>.md (6 份，全覆盖 138 组件)
 *   - design-system/ai/manifest.json
 *   - design-system/AGENTS.md (仅更新末尾受控路由区块，100% 保留原有规则)
 *
 * 用法：
 *   node tooling/ai-harness/build-ai-harness.mjs           # 生成全部产物
 *   node tooling/ai-harness/build-ai-harness.mjs --check   # 校验产物与源码同步
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dsRoot = path.resolve(__dirname, "../..");
const isCheck = process.argv.includes("--check");

const BEGIN_MARKER = "<!-- BEGIN OPENBITFUN-AI-HARNESS -->";
const END_MARKER = "<!-- END OPENBITFUN-AI-HARNESS -->";

const BUDGET = {
  compactRulesMaxBytes: 8 * 1024,
  bundleMaxBytes: 34 * 1024,
  totalContextMaxBytes: 48 * 1024,
};

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function readJson(relFromDs) {
  return JSON.parse(fs.readFileSync(path.join(dsRoot, relFromDs), "utf8"));
}

const NON_ENUM_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "object",
  "symbol",
  "bigint",
  "unknown",
  "any",
  "never",
  "void",
  "null",
  "undefined",
]);

function parseEnumValues(typeStr) {
  if (!typeStr || typeof typeStr !== "string") return null;
  if (/[(){}<>[\]=>]/.test(typeStr)) return null;
  const parts = typeStr
    .split("|")
    .map((p) => p.trim())
    .filter((p) => p && p !== "undefined" && p !== "null");
  if (parts.length < 2) return null;

  const literals = [];
  for (const p of parts) {
    const quoted = p.match(/^["']([^"']+)["']$/);
    if (quoted) {
      literals.push(quoted[1]);
      continue;
    }
    if (!NON_ENUM_TYPES.has(p) && /^[a-z0-9][a-z0-9-]*$/i.test(p) && !/^\d+$/.test(p) && !/^[A-Z]/.test(p)) {
      literals.push(p);
      continue;
    }
    return null;
  }
  return literals.length >= 2 ? literals : null;
}

function categorizeCssVar(name) {
  const rest = name.replace(/^--openbitfun-/, "");
  const head = rest.split("-")[0];
  if (["color", "space", "type", "radius", "control", "overlay", "motion", "shadow", "border", "layer", "opacity"].includes(head)) {
    return head;
  }
  return "other";
}

function parseCssVariables() {
  const files = [
    "packages/design-tokens/dist/tokens.css",
    "packages/theme-openbitfun/dist/themes.css",
  ];
  const all = new Set();
  for (const f of files) {
    const abs = path.join(dsRoot, f);
    if (!fs.existsSync(abs)) {
      throw new Error(`缺失构建 CSS 文件: ${f}（请先运行 pnpm run build:tokens && pnpm run build:theme）`);
    }
    const css = fs.readFileSync(abs, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/(--openbitfun-[a-zA-Z0-9_-]+)\s*:/g)) {
      all.add(m[1]);
    }
  }
  const sorted = [...all].sort();
  const byCategory = {};
  for (const v of sorted) {
    const cat = categorizeCssVar(v);
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(v);
  }
  return { total: sorted.length, all: sorted, byCategory };
}

async function loadRegistryAndEntryExports() {
  const regMod = await import(pathToFileURL(path.join(dsRoot, "packages/ui/dist/registry.js")).href);
  const componentRegistry = regMod.componentRegistry || regMod.default || [];

  const entries = [
    { importPath: "@openbitfun/ui", file: "packages/ui/dist/index.js" },
    { importPath: "@openbitfun/ui/flow-chat", file: "packages/ui/dist/flow-chat.js" },
    { importPath: "@openbitfun/ui/mobile", file: "packages/ui/dist/mobile.js" },
    { importPath: "@openbitfun/ui/brand", file: "packages/ui/dist/brand.js" },
  ];

  const entryExports = {};
  const symbolToEntries = new Map();
  for (const e of entries) {
    const mod = await import(pathToFileURL(path.join(dsRoot, e.file)).href);
    const names = Object.keys(mod).filter((k) => k !== "default").sort();
    entryExports[e.importPath] = names;
    for (const name of names) {
      if (!symbolToEntries.has(name)) symbolToEntries.set(name, []);
      symbolToEntries.get(name).push(e.importPath);
    }
  }

  return { componentRegistry, entryExports, symbolToEntries };
}

function resolveImportPath(comp, symbolToEntries) {
  const candidates = symbolToEntries.get(comp.name) || [];
  if (comp.category === "mobile" && candidates.includes("@openbitfun/ui/mobile")) return "@openbitfun/ui/mobile";
  if (comp.category === "flow-chat" && candidates.includes("@openbitfun/ui/flow-chat")) return "@openbitfun/ui/flow-chat";
  if (comp.category === "brand" && candidates.includes("@openbitfun/ui/brand")) return "@openbitfun/ui/brand";
  if (candidates.length > 0) return candidates[0];
  // Fallback by category if component is composite/non-top-level
  if (comp.category === "mobile") return "@openbitfun/ui/mobile";
  if (comp.category === "flow-chat") return "@openbitfun/ui/flow-chat";
  if (comp.category === "brand") return "@openbitfun/ui/brand";
  return "@openbitfun/ui";
}

function validateInputs({ componentRegistry, tasksData, gotchasData, symbolToEntries }) {
  const errors = [];
  const taskCategories = new Set();
  for (const t of tasksData.tasks) {
    for (const c of t.categories) {
      if (taskCategories.has(c)) {
        errors.push(`tasks.json category [${c}] 重复出现在多个任务包中`);
      }
      taskCategories.add(c);
    }
  }

  const missingExportWarnings = [];
  for (const comp of componentRegistry) {
    if (!taskCategories.has(comp.category)) {
      errors.push(`componentRegistry 组件 ${comp.name} (category=${comp.category}) 未被任何任务包覆盖`);
    }
    if (!symbolToEntries.has(comp.name)) {
      missingExportWarnings.push(`${comp.name} (${comp.category})`);
    }
  }

  for (const g of gotchasData.items || []) {
    if (!g.id || !g.title || !g.bad || !g.good || !Array.isArray(g.scopes)) {
      errors.push(`gotchas.json 存在字段不完整的条目: ${JSON.stringify(g)}`);
    }
  }

  if (errors.length) {
    console.error("❌ 输入校验失败：");
    errors.forEach((e) => console.error("  - " + e));
    process.exit(1);
  }

  if (missingExportWarnings.length) {
    console.warn(`⚠️ 提示：以下 ${missingExportWarnings.length} 个 registry 条目无同名顶层导出（多为复合/内部归档）：${missingExportWarnings.join(", ")}`);
  }
}

function buildCompactRules(gotchasData, stats) {
  const globalGotchas = (gotchasData.items || []).filter((g) => g.scopes.includes("global"));
  const lines = [
    "<!-- AUTO-GENERATED by design-system/tooling/ai-harness/build-ai-harness.mjs — DO NOT EDIT DIRECTLY -->",
    "# OpenBitFun Design System — 全局紧凑铁律 (Compact Rules)",
    "",
    `覆盖 \`@openbitfun/design-tokens\`（${stats.cssVariables} 个运行时 CSS 变量）、\`@openbitfun/theme-openbitfun\`（4 套主题）与 \`@openbitfun/ui\`（${stats.components} 个注册组件）。`,
    "",
    "## 1. 入口导入与分层边界（MUST）",
    "",
    "```tsx",
    "import \"@openbitfun/theme-openbitfun/default.css\";",
    "import \"@openbitfun/ui/styles.css\";",
    "// 若使用 @openbitfun/ui/mobile，必须额外导入：",
    "// import \"@openbitfun/ui/mobile.css\";",
    "import { ThemeRoot, Button } from \"@openbitfun/ui\";",
    "```",
    "",
    "| 入口包 | 适用范围 | 边界约束 |",
    "| :--- | :--- | :--- |",
    "| `@openbitfun/ui` | `primitive` / `action` / `form` / `feedback` / `navigation` | 与具体主题解耦；不依赖产品路由、store、locale 或 Tauri API |",
    "| `@openbitfun/ui/flow-chat` | `ChatComposer`、`AskUser`、`AmbientToolCard` / `ProminentToolCard` 等 52 个 FlowChat 组件 | 业务解析、store 与重渲染器留在产品适配器，通过语义 slot 传入 |",
    "| `@openbitfun/ui/mobile` | `Mobile*` 32 个移动端组件 | 必须搭配 `@openbitfun/ui/mobile.css` |",
    "| `@openbitfun/ui/brand` | `OpenBitFunMark`、`SubagentHatch`、`VoiceParticleLogo` 等 6 个品牌组件 | 禁止自行重绘品牌 SVG |",
    "",
    "## 2. 四条全局铁律（MUST & MUST NOT）",
    "",
    "1. **严禁硬编码颜色与引用参考色阶**：公共组件 CSS 与 JSX `style` 必须走 `--openbitfun-color-*` 等语义/系统变量；严禁使用原始 `#hex`/`rgb()` 或 `ref.color.*` / `--openbitfun-ref-*`。",
    "2. **文本截断走 `OverflowText`**：单行非编辑文本禁止写 `text-overflow: ellipsis`；标准 Button/Menu/Card 槽位已内置，勿二次包裹；`data-overflow-trigger` 只挂单个控件或行。",
    "3. **无按压缩放 + 正确 Portal 遮挡**：禁止 `:active { transform: scale(...) }`；自定义浮层走 `Portal` 并加 `data-openbitfun-native-webview-occlusion`。",
    "4. **禁止直改 `dist/`**：所有生成产物位于 `dist/`，严禁手动修改。",
    "",
    "## 3. 全局高频排坑速查（源自 `ai/gotchas.json`）",
    "",
    "| Gotcha ID | 错误写法（禁止） | 正确写法 | 门禁 |",
    "| :--- | :--- | :--- | :--- |",
  ];

  for (const g of globalGotchas) {
    lines.push(
      `| \`${g.id}\` | ${g.bad.replace(/\|/g, "\\|")} | ${g.good.replace(/\|/g, "\\|")} | ${g.ruleRef || "—"} |`
    );
  }

  lines.push(
    "",
    "## 4. AST 代码门禁与验证命令",
    "",
    "```bash",
    "# 对生成或修改的 TSX/CSS 运行 TypeScript AST 校验与自动修复",
    "node design-system/tooling/ai-harness/validate-ui-code.mjs --fix --json <file-or-dir>",
    "",
    "# 跨包或契约回归（在 design-system/ 目录执行）",
    "corepack pnpm run check",
    "```",
    ""
  );

  return lines.join("\n");
}

function summarizeProps(props) {
  if (!props || props.length === 0) return "—";
  return props
    .slice(0, 6)
    .map((p) => {
      let s = `\`${p.name}\``;
      if (p.enumValues && p.enumValues.length) {
        s += `(${p.enumValues.join("\\|")})`;
      }
      if (p.defaultValue !== undefined) {
        s += `=${p.defaultValue}`;
      }
      return s;
    })
    .join(", ") + (props.length > 6 ? ` (+${props.length - 6})` : "");
}

function buildTaskBundle(task, { enrichedComponents, gotchasData }) {
  const catSet = new Set(task.categories);
  const comps = enrichedComponents
    .filter((c) => catSet.has(c.category))
    .sort((a, b) => a.name.localeCompare(b.name));

  const lines = [
    "<!-- AUTO-GENERATED by design-system/tooling/ai-harness/build-ai-harness.mjs — DO NOT EDIT DIRECTLY -->",
    `# Task Bundle: ${task.id} — ${task.title}`,
    "",
    `> **适用场景**：${task.whenToUse}（共 **${comps.length}** 个注册组件）`,
    "",
    "## 1. 标准入口导入与 Gold Example",
    "",
    `- **组件入口**：\`${task.entryImport}\``,
    `- **样式入口**：${task.styleImports.map((s) => `\`${s}\``).join(" + ")}`,
    "",
    "```tsx",
    task.goldExample,
    "```",
    "",
    "## 2. 场景专属设计契约（Domain Rules）",
    "",
  ];

  for (const r of task.domainRules || []) {
    lines.push(`- ${r}`);
  }

  lines.push("", "### 质量底线（Quality Bars）", "");
  for (const q of task.qualityBars || []) {
    lines.push(`- [ ] ${q}`);
  }

  lines.push("", `## 3. 本场景注册组件白名单与关键 Props（${comps.length} 项）`, "");
  lines.push("| 组件名 | 入口 | 成熟度 | 关键 Props（含枚举/默认值） | 说明 |", "| :--- | :--- | :--- | :--- | :--- |");
  for (const c of comps) {
    const desc = (c.description || "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
    const shortDesc = desc.length > 72 ? desc.slice(0, 69) + "..." : desc;
    lines.push(`| \`${c.name}\` | \`${c.importPath}\` | ${c.maturity} | ${summarizeProps(c.props)} | ${shortDesc} |`);
  }

  const scopeSet = new Set(task.gotchaScopes || []);
  const scopedGotchas = (gotchasData.items || []).filter(
    (g) => !g.scopes.includes("global") && g.scopes.some((sc) => scopeSet.has(sc))
  );

  lines.push("", "## 4. 本场景高频排坑（Scoped Gotchas）", "");
  if (scopedGotchas.length === 0) {
    lines.push("本场景无额外专属坑点，严格遵循 `ai/rules.compact.md` 即可。", "");
  } else {
    for (const g of scopedGotchas) {
      lines.push(
        `- **\`${g.id}\` · ${g.title}**（${g.ruleRef || "设计契约"}）`,
        `  - **禁止**：${g.bad}`,
        `  - **必须**：${g.good}`,
        `  - **原因**：${g.why}`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

function buildAgentsManagedBlock({ tasksData, bundleSizes, compactRulesBytes, existingAgentsBaseBytes }) {
  const lines = [
    BEGIN_MARKER,
    "## AI Coding Agent 轻量上下文路由（Auto-Generated）",
    "",
    "使用 `@openbitfun/ui*` 编写消费端 TSX/CSS 时，请按以下 3 步加载最小上下文（**总上下文 ≤ 42 KB**）：",
    "",
    "1. **读取全局铁律**：`design-system/ai/rules.compact.md`（" + formatKb(compactRulesBytes) + "）",
    "2. **按场景只读 1 个任务包**：",
    "",
    "| 任务包 ID | 覆盖分类 | 入口包 | 任务包路径 | 单包大小 | 总上下文 |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
  ];

  // Estimate block bytes via fixed point on total column? We can compute exact once outer text is assembled.
  for (const t of tasksData.tasks) {
    const bSize = bundleSizes[t.id];
    const approxTotal = existingAgentsBaseBytes + compactRulesBytes + bSize;
    lines.push(
      `| \`${t.id}\` | ${t.categories.join(", ")} | \`${t.entryImport}\` | \`ai/bundles/${t.id}.md\` | ${formatKb(bSize)} | ${formatKb(approxTotal)} |`
    );
  }

  lines.push(
    "",
    "3. **AST 校验与自修**：写完 TSX/CSS 后运行：",
    "",
    "```bash",
    "node design-system/tooling/ai-harness/validate-ui-code.mjs --fix --json <file-or-dir>",
    "```",
    "",
    "- 全量机读组件/Props/Token 目录：`design-system/ai/catalog.json`",
    "- 全量结构化排坑：`design-system/ai/gotchas.json`",
    "- 源码/构建变更后同步：`node design-system/tooling/ai-harness/build-ai-harness.mjs`",
    END_MARKER
  );
  return lines.join("\n");
}

function mergeManagedSection(existingText, managedBlock) {
  const startIdx = existingText.indexOf(BEGIN_MARKER);
  const endIdx = existingText.indexOf(END_MARKER);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingText.slice(0, startIdx);
    const after = existingText.slice(endIdx + END_MARKER.length);
    const normalizedAfter = after.startsWith("\n") ? after : "\n" + after;
    return before + managedBlock + normalizedAfter;
  }
  const trimmed = existingText.replace(/\n+$/g, "");
  return trimmed + "\n\n" + managedBlock + "\n";
}

async function main() {
  const gotchasData = readJson("ai/gotchas.json");
  const tasksData = readJson("ai/tasks.json");
  const cssVars = parseCssVariables();
  const { componentRegistry, entryExports, symbolToEntries } = await loadRegistryAndEntryExports();

  validateInputs({ componentRegistry, tasksData, gotchasData, symbolToEntries });

  const enrichedComponents = componentRegistry.map((c) => ({
    name: c.name,
    category: c.category,
    maturity: c.maturity,
    description: c.description,
    importPath: resolveImportPath(c, symbolToEntries),
    hasDirectExport: symbolToEntries.has(c.name),
    platforms: c.platforms || [c.category === "mobile" ? "mobile" : "web"],
    states: c.states || [],
    tokens: c.tokens || [],
    props: (c.props || []).map((p) => {
      const enumValues = parseEnumValues(p.type);
      return {
        name: p.name,
        type: p.type,
        ...(p.defaultValue !== undefined ? { defaultValue: p.defaultValue } : {}),
        ...(enumValues ? { enumValues } : {}),
      };
    }),
  }));

  const stats = {
    components: enrichedComponents.length,
    directExportsTotal: Object.values(entryExports).reduce((sum, arr) => sum + arr.length, 0),
    cssVariables: cssVars.total,
    gotchas: (gotchasData.items || []).length,
    bundles: tasksData.tasks.length,
  };

  const catalog = {
    version: "1.0.0",
    generatedBy: "design-system/tooling/ai-harness/build-ai-harness.mjs",
    stats,
    entryExports,
    cssVariables: cssVars.all,
    cssVariablesByCategory: cssVars.byCategory,
    components: enrichedComponents,
  };
  const catalogContent = JSON.stringify(catalog, null, 2) + "\n";

  const compactRulesContent = buildCompactRules(gotchasData, stats);
  const compactRulesBytes = Buffer.byteLength(compactRulesContent, "utf8");

  const bundleContents = {};
  const bundleSizes = {};
  for (const t of tasksData.tasks) {
    const txt = buildTaskBundle(t, { enrichedComponents, gotchasData });
    bundleContents[t.id] = txt;
    bundleSizes[t.id] = Buffer.byteLength(txt, "utf8");
  }

  const agentsPath = path.join(dsRoot, "AGENTS.md");
  const existingAgents = fs.readFileSync(agentsPath, "utf8");
  // Fixed-point pass for AGENTS.md size
  let nextAgents = existingAgents;
  let agentsBytes = Buffer.byteLength(existingAgents, "utf8");
  for (let i = 0; i < 3; i++) {
    const block = buildAgentsManagedBlock({
      tasksData,
      bundleSizes,
      compactRulesBytes,
      existingAgentsBaseBytes: agentsBytes,
    });
    nextAgents = mergeManagedSection(existingAgents, block);
    agentsBytes = Buffer.byteLength(nextAgents, "utf8");
  }

  // Budget enforcement
  const budgetFailures = [];
  if (compactRulesBytes > BUDGET.compactRulesMaxBytes) {
    budgetFailures.push(`ai/rules.compact.md (${compactRulesBytes} B) 超过 ${BUDGET.compactRulesMaxBytes} B`);
  }
  let maxBundleId = "";
  let maxBundleBytes = 0;
  for (const t of tasksData.tasks) {
    const sz = bundleSizes[t.id];
    if (sz > maxBundleBytes) {
      maxBundleBytes = sz;
      maxBundleId = t.id;
    }
    if (sz > BUDGET.bundleMaxBytes) {
      budgetFailures.push(`ai/bundles/${t.id}.md (${sz} B) 超过单包预算 ${BUDGET.bundleMaxBytes} B`);
    }
  }
  const maxTotalBytes = agentsBytes + compactRulesBytes + maxBundleBytes;
  if (maxTotalBytes > BUDGET.totalContextMaxBytes) {
    budgetFailures.push(`最大单任务上下文 [${maxBundleId}] (${formatKb(maxTotalBytes)}) 超过 ${formatKb(BUDGET.totalContextMaxBytes)}`);
  }
  if (budgetFailures.length) {
    console.error("❌ 上下文预算门禁失败：");
    budgetFailures.forEach((f) => console.error("  - " + f));
    process.exit(1);
  }

  const outputs = [
    { rel: "AGENTS.md", content: nextAgents },
    { rel: "ai/rules.compact.md", content: compactRulesContent },
    { rel: "ai/catalog.json", content: catalogContent },
    ...tasksData.tasks.map((t) => ({
      rel: `ai/bundles/${t.id}.md`,
      content: bundleContents[t.id],
    })),
  ];

  const manifestObj = {
    version: "1.0.0",
    generatedBy: "design-system/tooling/ai-harness/build-ai-harness.mjs",
    stats: {
      ...stats,
      maxSingleTaskContextBytes: maxTotalBytes,
      maxSingleTaskBundle: maxBundleId,
    },
    files: outputs.map((o) => ({
      path: `design-system/${o.rel}`,
      bytes: Buffer.byteLength(o.content, "utf8"),
    })),
  };
  outputs.push({ rel: "ai/manifest.json", content: JSON.stringify(manifestObj, null, 2) + "\n" });

  if (isCheck) {
    const drift = [];
    for (const o of outputs) {
      const abs = path.join(dsRoot, o.rel);
      if (!fs.existsSync(abs)) {
        drift.push(`缺失产物: design-system/${o.rel}`);
      } else if (fs.readFileSync(abs, "utf8") !== o.content) {
        drift.push(`内容漂移: design-system/${o.rel}`);
      }
    }
    if (drift.length) {
      console.error("❌ OpenBitFun AI Harness 未同步：");
      drift.forEach((d) => console.error("  - " + d));
      process.exit(1);
    }
    console.log(
      `✅ OpenBitFun AI Harness 校验通过：${outputs.length} 个文件完全同步，最大单任务上下文 ${formatKb(maxTotalBytes)} (${maxBundleId}) ≤ ${formatKb(BUDGET.totalContextMaxBytes)}。`
    );
    return;
  }

  for (const o of outputs) {
    const abs = path.join(dsRoot, o.rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, o.content, "utf8");
  }

  console.log("=== OpenBitFun AI Harness 构建完成 ===");
  console.log(
    `统计: ${stats.components} 注册组件 / ${stats.directExportsTotal} 导出符号 / ${stats.cssVariables} CSS 变量 / ${stats.gotchas} 排坑 / ${stats.bundles} 任务包`
  );
  for (const o of outputs) {
    const b = Buffer.byteLength(o.content, "utf8");
    console.log(`  - design-system/${o.rel} (${formatKb(b)}, ${b} B)`);
  }
  console.log(
    `✅ 上下文预算达标：最大单任务开销 [${maxBundleId}] = ${formatKb(maxTotalBytes)} (${maxTotalBytes} B ≤ ${BUDGET.totalContextMaxBytes} B)`
  );
}

main().catch((err) => {
  console.error("❌ 构建异常：", err);
  process.exit(1);
});
