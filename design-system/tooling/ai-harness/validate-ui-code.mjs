#!/usr/bin/env node
/**
 * OpenBitFun Design System — TypeScript AST Validator (validate-ui-code.mjs)
 * 使用工作区 TypeScript Compiler API 对消费端 .tsx / .jsx / .ts / .css 进行静态 AST 校验与自动修复。
 *
 * 用法：
 *   node design-system/tooling/ai-harness/validate-ui-code.mjs [--json] [--fix] <file-or-dir ...>
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dsRoot = path.resolve(__dirname, "../..");

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  console.log(
    "用法: node design-system/tooling/ai-harness/validate-ui-code.mjs [--json] [--fix] <file-or-dir ...>\n" +
      "选项:\n" +
      "  --json   输出结构化 JSON（含 line / column / ruleId / gotchaId / fixHint / autoFixable）\n" +
      "  --fix    基于 AST Span 安全自动修复（如跨入口迁移导入、移除冗余默认 prop），随后重新校验"
  );
  process.exit(0);
}

const isJson = rawArgs.includes("--json");
const isFix = rawArgs.includes("--fix");
const targetArgs = rawArgs.filter((a) => !a.startsWith("--"));

if (targetArgs.length === 0) {
  console.error("❌ 请提供至少一个文件或目录路径（例如：apps/design-lab/src 或 demo.tsx）");
  process.exit(1);
}

const requireFromUi = createRequire(path.join(dsRoot, "packages/ui/package.json"));
const ts = requireFromUi("typescript");

const catalogPath = path.join(dsRoot, "ai/catalog.json");
if (!fs.existsSync(catalogPath)) {
  console.error("❌ 缺失 ai/catalog.json，请先运行 `node design-system/tooling/ai-harness/build-ai-harness.mjs`");
  process.exit(1);
}
const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));

const gotchaById = new Map();
const gotchasPath = path.join(dsRoot, "ai/gotchas.json");
if (fs.existsSync(gotchasPath)) {
  const gData = JSON.parse(fs.readFileSync(gotchasPath, "utf8"));
  for (const item of gData.items || []) gotchaById.set(item.id, item);
}

const UI_ENTRIES = new Set([
  "@openbitfun/ui",
  "@openbitfun/ui/flow-chat",
  "@openbitfun/ui/mobile",
  "@openbitfun/ui/brand",
]);

const entryExportSets = new Map();
const symbolToEntry = new Map();
for (const [entry, syms] of Object.entries(catalog.entryExports || {})) {
  entryExportSets.set(entry, new Set(syms));
  for (const s of syms) {
    if (!symbolToEntry.has(s)) symbolToEntry.set(s, []);
    symbolToEntry.get(s).push(entry);
  }
}

const cssVarSet = new Set(catalog.cssVariables || []);
const componentByName = new Map();
for (const c of catalog.components || []) {
  componentByName.set(c.name, c);
}

const IGNORE_DIRS = new Set(["node_modules", "dist", ".git", ".turbo", "coverage"]);
const VALID_EXTS = new Set([".tsx", ".jsx", ".ts", ".css"]);

function collectFiles(inputs) {
  const out = [];
  const seen = new Set();
  function walk(p) {
    const abs = path.resolve(process.cwd(), p);
    if (!fs.existsSync(abs)) {
      out.push({ abs, missing: true });
      return;
    }
    const st = fs.statSync(abs);
    if (st.isFile()) {
      const ext = path.extname(abs);
      if (VALID_EXTS.has(ext) && !abs.endsWith(".d.ts") && !seen.has(abs)) {
        seen.add(abs);
        out.push({ abs, missing: false });
      }
      return;
    }
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        walk(path.join(abs, entry.name));
      }
    }
  }
  for (const inp of inputs) walk(inp);
  return out;
}

function getLineCol(sf, pos) {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function extractStaticAttrValue(initializer) {
  if (!initializer) return { kind: "boolean", value: "true" };
  if (ts.isStringLiteral(initializer)) {
    return { kind: "string", value: initializer.text };
  }
  if (ts.isJsxExpression(initializer) && initializer.expression) {
    const expr = initializer.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { kind: "string", value: expr.text };
    }
    if (expr.kind === ts.SyntaxKind.TrueKeyword) return { kind: "boolean", value: "true" };
    if (expr.kind === ts.SyntaxKind.FalseKeyword) return { kind: "boolean", value: "false" };
    if (ts.isNumericLiteral(expr)) return { kind: "number", value: expr.text };
  }
  return null;
}

function normalizeDefaultValue(defVal) {
  if (defVal === undefined || defVal === null) return null;
  const s = String(defVal).trim();
  const m = s.match(/^["'](.*)["']$/);
  return m ? m[1] : s;
}

function inspectTsLikeFile(abs, rel, text, collectFixes = false) {
  const ext = path.extname(abs);
  const scriptKind =
    ext === ".tsx" ? ts.ScriptKind.TSX : ext === ".jsx" ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, scriptKind);

  const fileFindings = [];
  const edits = [];

  function pushFinding({ severity, ruleId, gotchaId = null, pos = 0, message, fixHint, autoFixable = false }) {
    const { line, column } = getLineCol(sf, pos);
    const gotcha = gotchaId ? gotchaById.get(gotchaId) : null;
    fileFindings.push({
      severity,
      ruleId,
      gotchaId,
      file: rel,
      line,
      column,
      message,
      fixHint: fixHint || (gotcha ? gotcha.good : null),
      autoFixable,
    });
  }

  const localToComponent = new Map();
  let hasMobileComponentImport = false;
  let hasUiStylesCssImport = false;
  let hasMobileCssImport = false;

  // Pass 1: Imports
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const modSpec = stmt.moduleSpecifier.text;

    if (modSpec === "@openbitfun/ui/styles.css") hasUiStylesCssImport = true;
    if (modSpec === "@openbitfun/ui/mobile.css") hasMobileCssImport = true;
    if (modSpec === "@openbitfun/ui/mobile") hasMobileComponentImport = true;

    if (!UI_ENTRIES.has(modSpec)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    const named = clause.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;

    const validSet = entryExportSets.get(modSpec) || new Set();
    const keepSpecifiers = [];
    const migrateGroups = new Map(); // targetEntry -> [specText]
    let needsMigration = false;

    for (const spec of named.elements) {
      const specText = spec.getText(sf);
      if (spec.isTypeOnly) {
        keepSpecifiers.push(specText);
        continue;
      }
      const importedName = (spec.propertyName || spec.name).text;
      const localName = spec.name.text;

      if (validSet.has(importedName)) {
        keepSpecifiers.push(specText);
        if (componentByName.has(importedName)) {
          localToComponent.set(localName, importedName);
        }
        continue;
      }

      const candidateEntries = symbolToEntry.get(importedName) || [];
      if (candidateEntries.length > 0) {
        const targetEntry = candidateEntries[0];
        needsMigration = true;
        if (!migrateGroups.has(targetEntry)) migrateGroups.set(targetEntry, []);
        migrateGroups.get(targetEntry).push(specText);
        pushFinding({
          severity: "error",
          ruleId: "OBF01",
          gotchaId: "wrong-package-entrypoint",
          pos: spec.getStart(sf),
          message: `符号 \`${importedName}\` 不在 \`${modSpec}\` 中，应从 \`${targetEntry}\` 导入`,
          fixHint: `import { ${specText} } from "${targetEntry}";`,
          autoFixable: true,
        });
      } else {
        keepSpecifiers.push(specText);
        pushFinding({
          severity: "error",
          ruleId: "OBF02",
          gotchaId: "hallucinated-ui-export",
          pos: spec.getStart(sf),
          message: `\`${modSpec}\` 及其子包均不存在导出符号 \`${importedName}\``,
        });
      }
    }

    if (collectFixes && needsMigration) {
      const rebuilt = [];
      if (keepSpecifiers.length > 0) {
        rebuilt.push(`import { ${keepSpecifiers.join(", ")} } from "${modSpec}";`);
      }
      for (const [targetEntry, specs] of migrateGroups.entries()) {
        rebuilt.push(`import { ${specs.join(", ")} } from "${targetEntry}";`);
      }
      edits.push({
        start: stmt.getStart(sf),
        end: stmt.getEnd(),
        replacement: rebuilt.join("\n"),
        fixMeta: {
          file: rel,
          ruleId: "OBF01",
          gotchaId: "wrong-package-entrypoint",
          description: `已将错误入口导入从 ${modSpec} 迁移至对应子包`,
        },
      });
    }
  }

  if (hasMobileComponentImport && hasUiStylesCssImport && !hasMobileCssImport) {
    pushFinding({
      severity: "warning",
      ruleId: "OBF10",
      gotchaId: "mobile-css-and-touch-wrapping",
      pos: 0,
      message: "导入了 @openbitfun/ui/mobile 与 @openbitfun/ui/styles.css，但缺少 @openbitfun/ui/mobile.css",
    });
  }

  // Pass 2: Recursive AST walk for JSX & CSS token literals
  function checkStyleObjectLiteral(objLiteral) {
    for (const prop of objLiteral.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const keyName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
      const valNode = prop.initializer;
      let strVal = null;
      if (ts.isStringLiteral(valNode) || ts.isNoSubstitutionTemplateLiteral(valNode)) {
        strVal = valNode.text;
      }
      if (strVal === null) continue;

      if (keyName === "textOverflow" && strVal === "ellipsis") {
        pushFinding({
          severity: "warning",
          ruleId: "OBF08",
          gotchaId: "use-overflow-text-not-ellipsis",
          pos: prop.getStart(sf),
          message: 'JSX style 中手写了 textOverflow: "ellipsis"，单行非编辑文本应使用 <OverflowText>',
        });
      }

      if (/(?:#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\()/i.test(strVal) && !strVal.includes("var(--openbitfun-")) {
        pushFinding({
          severity: "error",
          ruleId: "OBF05",
          gotchaId: "raw-color-in-component",
          pos: valNode.getStart(sf),
          message: `JSX style 属性 \`${keyName || "style"}\` 使用了硬编码颜色 (${strVal})，请改用 --openbitfun-color-* 语义变量`,
        });
      }
    }
  }

  function checkTokenStrings(node, rawStr) {
    if (/(?:--openbitfun-ref-|\bref\.color\.[a-z0-9_.]+)/i.test(rawStr)) {
      pushFinding({
        severity: "error",
        ruleId: "OBF07",
        gotchaId: "reference-color-not-runtime",
        pos: node.getStart(sf),
        message: `检测到参考色阶引用 (${rawStr.slice(0, 60)})，ref.color.* 不输出运行时 CSS 变量`,
      });
    }
    const varRe = /var\(\s*(--openbitfun-[a-zA-Z0-9_-]+)/g;
    let m;
    while ((m = varRe.exec(rawStr)) !== null) {
      const varName = m[1];
      if (!varName.startsWith("--openbitfun-ref-") && !cssVarSet.has(varName)) {
        pushFinding({
          severity: "error",
          ruleId: "OBF06",
          gotchaId: "unknown-openbitfun-token",
          pos: node.getStart(sf),
          message: `引用了不存在的 CSS 变量: ${varName}`,
        });
      }
    }
  }

  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagName = ts.isIdentifier(node.tagName) ? node.tagName.text : null;
      const importedName = tagName ? localToComponent.get(tagName) : null;
      const compMeta = importedName ? componentByName.get(importedName) : null;
      const propsByName = new Map((compMeta?.props || []).map((p) => [p.name, p]));

      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const attrName = attr.name.text;

        if (attrName === "data-overflow-trigger" && (tagName === "ul" || tagName === "ol" || tagName === "Listbox" || tagName === "MenuList")) {
          pushFinding({
            severity: "error",
            ruleId: "OBF09",
            gotchaId: "overflow-trigger-scope",
            pos: attr.getStart(sf),
            message: `严禁将 data-overflow-trigger 挂载在列表容器 <${tagName}> 上，必须挂在单个控件或单行`,
          });
        }

        if (attrName === "style" && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression && ts.isObjectLiteralExpression(attr.initializer.expression)) {
          checkStyleObjectLiteral(attr.initializer.expression);
        }

        if (compMeta && propsByName.has(attrName)) {
          const propMeta = propsByName.get(attrName);
          const staticVal = extractStaticAttrValue(attr.initializer);
          if (staticVal) {
            if (staticVal.kind === "string" && propMeta.enumValues && propMeta.enumValues.length > 0) {
              if (!propMeta.enumValues.includes(staticVal.value)) {
                pushFinding({
                  severity: "error",
                  ruleId: "OBF03",
                  gotchaId: "invalid-component-prop-enum",
                  pos: attr.getStart(sf),
                  message: `<${tagName}> 属性 ${attrName}="${staticVal.value}" 不在合法枚举 [${propMeta.enumValues.join(" | ")}] 中`,
                  fixHint: `改用合法枚举值之一: ${propMeta.enumValues.join(" | ")}`,
                });
              }
            }
            const normDefault = normalizeDefaultValue(propMeta.defaultValue);
            if (normDefault !== null && staticVal.value === normDefault) {
              pushFinding({
                severity: "warning",
                ruleId: "OBF04",
                gotchaId: "redundant-default-prop",
                pos: attr.getStart(sf),
                message: `<${tagName}> 显式传递了与默认值相同的冗余属性 ${attrName}=${propMeta.defaultValue}`,
                fixHint: `省略冗余默认属性 ${attrName}`,
                autoFixable: true,
              });
              if (collectFixes) {
                edits.push({
                  start: attr.getFullStart(),
                  end: attr.getEnd(),
                  replacement: "",
                  fixMeta: {
                    file: rel,
                    ruleId: "OBF04",
                    gotchaId: "redundant-default-prop",
                    description: `已移除 <${tagName}> 冗余默认属性 ${attrName}`,
                  },
                });
              }
            }
          }
        }
      }
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkTokenStrings(node, node.text);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      checkTokenStrings(node, node.text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { findings: fileFindings, edits };
}

function inspectCssFile(abs, rel, text) {
  const findings = [];
  const norm = abs.split(path.sep).join("/");
  if (norm.includes("/packages/design-tokens/") || norm.includes("/packages/theme-openbitfun/")) {
    return { findings, edits: [] };
  }

  const lines = text.split("\n");
  let inComment = false;
  let inActiveBlock = false;
  let activeDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const lineNum = i + 1;

    // Basic multiline comment tracking
    if (inComment) {
      const endIdx = line.indexOf("*/");
      if (endIdx === -1) continue;
      line = line.slice(endIdx + 2);
      inComment = false;
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, "");
    const openC = line.indexOf("/*");
    if (openC !== -1) {
      line = line.slice(0, openC);
      inComment = true;
    }

    if (/:active\b/.test(line) && line.includes("{")) {
      inActiveBlock = true;
      activeDepth = 1;
    } else if (inActiveBlock) {
      for (const ch of line) {
        if (ch === "{") activeDepth++;
        else if (ch === "}") activeDepth--;
      }
      if (activeDepth <= 0) inActiveBlock = false;
    }

    if (inActiveBlock && /transform\s*:\s*[^;]*scale\(/i.test(line)) {
      findings.push({
        severity: "warning",
        ruleId: "OBF11",
        gotchaId: "no-press-scale-motion",
        file: rel,
        line: lineNum,
        column: 1,
        message: "检测到 :active 块内使用 transform: scale(...)，OpenBitFun 契约禁止按压缩放反馈",
        fixHint: gotchaById.get("no-press-scale-motion")?.good || null,
        autoFixable: false,
      });
    }

    if (/(?:--openbitfun-ref-|\bref\.color\.[a-z0-9_.]+)/i.test(line)) {
      findings.push({
        severity: "error",
        ruleId: "OBF07",
        gotchaId: "reference-color-not-runtime",
        file: rel,
        line: lineNum,
        column: 1,
        message: "CSS 中引用了参考色阶 ref.color.* / --openbitfun-ref-*，请改用语义变量",
        fixHint: gotchaById.get("reference-color-not-runtime")?.good || null,
        autoFixable: false,
      });
    }

    const varRe = /var\(\s*(--openbitfun-[a-zA-Z0-9_-]+)/g;
    let m;
    while ((m = varRe.exec(line)) !== null) {
      if (!m[1].startsWith("--openbitfun-ref-") && !cssVarSet.has(m[1])) {
        findings.push({
          severity: "error",
          ruleId: "OBF06",
          gotchaId: "unknown-openbitfun-token",
          file: rel,
          line: lineNum,
          column: m.index + 1,
          message: `CSS 引用了未定义的变量: ${m[1]}`,
          fixHint: gotchaById.get("unknown-openbitfun-token")?.good || null,
          autoFixable: false,
        });
      }
    }

    if (
      !line.trim().startsWith("--_") &&
      /(?:#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\()/i.test(line) &&
      !line.includes("var(--openbitfun-")
    ) {
      findings.push({
        severity: "warning",
        ruleId: "OBF05",
        gotchaId: "raw-color-in-component",
        file: rel,
        line: lineNum,
        column: 1,
        message: "CSS 存在硬编码颜色值，公共组件样式应使用 --openbitfun-color-* 变量",
        fixHint: gotchaById.get("raw-color-in-component")?.good || null,
        autoFixable: false,
      });
    }
  }

  return { findings, edits: [] };
}

function applySpanEdits(text, edits) {
  if (!edits.length) return { text, applied: [] };
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  const applied = [];
  let out = text;
  let lastStart = Infinity;
  for (const e of sorted) {
    if (e.end > lastStart) continue; // skip overlapping edit safely
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    lastStart = e.start;
    applied.push(e.fixMeta);
  }
  applied.reverse();
  return { text: out, applied };
}

const targets = collectFiles(targetArgs);
const allFindings = [];
const allFixes = [];

for (const item of targets) {
  const rel = path.relative(process.cwd(), item.abs) || item.abs;
  if (item.missing) {
    allFindings.push({
      severity: "error",
      ruleId: "OBF00",
      gotchaId: null,
      file: rel,
      line: 1,
      column: 1,
      message: `目标路径不存在: ${item.abs}`,
      fixHint: "请检查传入的文件或目录路径",
      autoFixable: false,
    });
    continue;
  }

  const ext = path.extname(item.abs);
  let text = fs.readFileSync(item.abs, "utf8");

  if (ext === ".css") {
    const res = inspectCssFile(item.abs, rel, text);
    allFindings.push(...res.findings);
  } else {
    if (isFix) {
      const pre = inspectTsLikeFile(item.abs, rel, text, true);
      if (pre.edits.length > 0) {
        const applied = applySpanEdits(text, pre.edits);
        if (applied.text !== text) {
          fs.writeFileSync(item.abs, applied.text, "utf8");
          text = applied.text;
          allFixes.push(...applied.applied);
        }
      }
    }
    const res = inspectTsLikeFile(item.abs, rel, text, false);
    allFindings.push(...res.findings);
  }
}

const errors = allFindings.filter((f) => f.severity === "error");
const warnings = allFindings.filter((f) => f.severity === "warning");

if (isJson) {
  console.log(
    JSON.stringify(
      {
        ok: errors.length === 0,
        checkedFiles: targets.length,
        fixedCount: allFixes.length,
        fixes: allFixes,
        summary: {
          errors: errors.length,
          warnings: warnings.length,
        },
        findings: allFindings,
      },
      null,
      2
    )
  );
  process.exit(errors.length ? 1 : 0);
}

console.log(`=== OpenBitFun AST UI 门禁 (Checked ${targets.length} files) ===`);
if (allFixes.length) {
  console.log(`🔧 已自动修复 (${allFixes.length}):`);
  for (const fx of allFixes) {
    console.log(`  [${fx.ruleId}/${fx.gotchaId}] [${fx.file}] ${fx.description}`);
  }
}
if (warnings.length) {
  console.log(`⚠️ 警告 (${warnings.length}):`);
  for (const w of warnings) {
    const tag = w.gotchaId ? `${w.ruleId}/${w.gotchaId}` : w.ruleId;
    console.log(`  [${tag}] ${w.file}:${w.line}:${w.column} ${w.message}`);
  }
}
if (errors.length) {
  console.error(`❌ 失败 (${errors.length}):`);
  for (const e of errors) {
    const tag = e.gotchaId ? `${e.ruleId}/${e.gotchaId}` : e.ruleId;
    console.error(`  [${tag}] ${e.file}:${e.line}:${e.column} ${e.message}`);
  }
  process.exit(1);
} else {
  console.log(`✅ 全部通过：0 错误（${warnings.length} 条警告）。`);
}
