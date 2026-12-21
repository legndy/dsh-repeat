/* @local/dsh-gateway-stabilizer — 设置页客户端半侧（v3.7.1）。
 *
 * 手写、免构建、零新增运行时依赖的 DSH client 模块：lazy-CJS factory 格式
 * （注册进 window.__ModuleLoader__，页面按需物化），React 取自 DSH 共享模块
 * 表，不打包副本；配置读写只走 ctx.configForms（设置服务共享镜像，宿主
 * 校验完整 Config、volatile 字段热提交），不依赖 DSH 私有源码路径。
 *
 * 信息架构（方案 A）：首屏只暴露 2 个核心折叠卡片（重复调用去重 / 残缺续走）
 * 与 1 个默认收起的「高级」折叠卡片；细项与低频例外收起展示，有覆盖项时在
 * 卡片头部亮起「已自定义 N 项」角标，避免隐藏状态。`envLockDisable` 由挂载行
 * 启动表达式维护。纯函数（deriveGroups 等）单独导出供离线测试驱动，不依赖 DOM。
 */
window.__ModuleLoader__.load({ id: "@local/dsh-gateway-stabilizer", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
const react = require("react");

const NS = "dsh-gateway-stabilizer";
const SECTION_SLOT = "settings.section";
const SECTION_ORDER = 70;
const SECTION_LABEL = "网关稳态仪";

const REPLAY_MODES = ["all", "mutating", "off"];
const READ_REPLAY_MODES = ["replay", "annotate", "off"];
const SIDE_EFFECT_MODES = ["fold", "off"];
const RECEIPT_MODES = ["annotate", "off"];

const OPTION_LABELS = {
  replayMode: {
    all: "全部工具",
    mutating: "仅写与命令",
    off: "关闭",
  },
  readReplayMode: {
    replay: "回放缓存",
    annotate: "仅标注警告",
    off: "关闭",
  },
  sideEffectPolicy: {
    fold: "折叠",
    off: "关闭",
  },
  receiptCheck: {
    annotate: "记录日志",
    off: "关闭",
  },
};

const DEFAULT_EXCLUDE = [
  "wait_agent", "job_output", "job_list", "job_kill",
  "terminal_read", "terminal_send", "terminal_signal",
  "user_terminal_read", "ask_user_question",
  "turn_continue",
];

const DEFAULT_CFG = {
  fallbackContinue: true,
  fallbackMaxPerTurn: 3,
  replayMode: "all",
  replayAfter: 2,
  readReplayMode: "replay",
  sideEffectPolicy: "fold",
  replayExclude: DEFAULT_EXCLUDE,
  receiptCheck: "annotate",
};

const EDITABLE_FIELDS = Object.keys(DEFAULT_CFG);
const REPLAY_POLICY_FIELDS = ["replayMode", "readReplayMode", "sideEffectPolicy"];

function report(what, error) {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`@local/dsh-gateway-stabilizer: ${what}：${message}`);
}

/** Read one service off a client context owner without throwing. */
function serviceAt(owner, name) {
  try {
    if (owner !== null && owner !== undefined && typeof owner.get === "function") {
      const value = owner.get(name);
      if (value !== undefined && value !== null) return value;
    }
  } catch (error) { /* fall through to the property read */ }
  try {
    const value = owner === null || owner === undefined ? undefined : owner[name];
    return value === undefined || value === null ? undefined : value;
  } catch (error) {
    return undefined;
  }
}

/** inject(names, wire) with fail-soft reporting; the wire runs per owner. */
function injectAt(ctx, names, what, wire) {
  if (ctx === null || ctx === undefined || typeof ctx.inject !== "function") return;
  try {
    ctx.inject(names, (owner) => {
      try { wire(owner); } catch (error) { report(what, error); }
    });
  } catch (error) { report(what, error); }
}

/** Run one registration inside the owner's effect scope when available. */
function serveOn(owner, serve, name) {
  const effect = owner === null || owner === undefined ? undefined : owner.effect;
  if (typeof effect === "function") effect.call(owner, serve, name);
  else serve();
}

// ---------------------------------------------------------------------------
// Pure model — exported for the offline suite; no DOM, no React here.
// ---------------------------------------------------------------------------

function pick(value, fallback) {
  return value === undefined || value === null ? fallback : value;
}

/** One tool name per line; blank lines and surrounding spaces drop. */
function parseToolList(text) {
  if (typeof text !== "string") return [];
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
}

function formatToolList(names) {
  return Array.isArray(names) ? names.join("\n") : "";
}

/** Integers only, at least `min` — the page refuses anything else. */
function isIntAtLeast(raw, min) {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= min;
}

/**
 * True when the parsed list is identical to the current EFFECTIVE value —
 * an unchanged commit must stay silent (no explicit override, no revision
 * bump). Exported pure for the offline suite.
 */
function textListEquals(names, current) {
  return Array.isArray(current)
    && names.length === current.length
    && names.every((name, at) => name === current[at]);
}

function valueEqualsDefault(field, value) {
  const def = DEFAULT_CFG[field];
  if (Array.isArray(def)) {
    const effective = pick(value, def);
    return Array.isArray(effective) && textListEquals(effective, def);
  }
  return pick(value, def) === def;
}

/**
 * Fields that can be unset on the user layer. When `userLayer` is provided
 * (the real DSH snapshot always includes `snapshot.user`), presence there is
 * authoritative so inherited non-default base values never light up a no-op
 * reset button. Without `userLayer`, fall back to comparing against defaults.
 */
function overriddenFields(value, userLayer) {
  const userObj = userLayer !== null && typeof userLayer === "object" && !Array.isArray(userLayer)
    ? userLayer
    : null;
  if (userObj !== null) {
    return EDITABLE_FIELDS.filter(field => Object.prototype.hasOwnProperty.call(userObj, field));
  }
  return EDITABLE_FIELDS.filter(field => !valueEqualsDefault(field, value ? value[field] : undefined));
}

function countCustomFields(value, userObj, fields) {
  if (userObj !== null) {
    return fields.filter(field => Object.prototype.hasOwnProperty.call(userObj, field)).length;
  }
  return fields.filter(field => !valueEqualsDefault(field, value ? value[field] : undefined)).length;
}

/**
 * Derive the 3 collapsible card groups from the volatile snapshot value:
 *   1. `replay`   — master switch + 4 fine-grained dedup controls (collapsed)
 *   2. `fallback` — master switch + always-on TURN_END badge + cap (collapsed)
 *   3. `advanced` — telemetry + exclusion list (collapsed, no master switch)
 */
function deriveGroups(value, userLayer, opts) {
  const userObj = userLayer !== null && typeof userLayer === "object" && !Array.isArray(userLayer)
    ? userLayer
    : null;
  const allOff = pick(value && value.envLockDisable, false) === true;
  const readOnly = opts !== null && opts !== undefined && opts.writable === false;
  const locked = allOff || readOnly;
  const fallbackOn = pick(value && value.fallbackContinue, true) === true;
  const replayMode = pick(value && value.replayMode, "all");
  const readReplayMode = pick(value && value.readReplayMode, "replay");
  const sideEffectPolicy = pick(value && value.sideEffectPolicy, "fold");
  const replayExclude = pick(value && value.replayExclude, DEFAULT_EXCLUDE);

  const replayOn = replayMode !== "off"
    || readReplayMode === "replay"
    || sideEffectPolicy !== "off";
  const replayAnnotateOnly = !replayOn && readReplayMode === "annotate";
  const replayOverrides = countCustomFields(
    value,
    userObj,
    ["replayMode", "replayAfter", "readReplayMode", "sideEffectPolicy"],
  );
  const fallbackOverrides = countCustomFields(value, userObj, ["fallbackMaxPerTurn"]);
  const advancedOverrides = countCustomFields(value, userObj, ["receiptCheck", "replayExclude"]);

  const replayTag = replayAnnotateOnly
    ? "仅标注警告"
    : (replayOverrides > 0 ? `已自定义 ${replayOverrides} 项` : null);
  const replayTagTone = replayAnnotateOnly
    ? "muted"
    : (replayOverrides > 0 ? "accent" : null);
  const replayExtraTag = replayAnnotateOnly && replayOverrides > 0
    ? `已自定义 ${replayOverrides} 项`
    : null;

  return {
    allDisabled: locked,
    banner: allOff
      ? "DGS_DISABLE=1 已停用插件，本页改动暂不生效；取消该环境变量并重启后恢复。"
      : (readOnly ? "当前配置只读，暂无法在此页修改。" : null),
    groups: [
      {
        key: "replay",
        title: "重复调用去重",
        tag: replayTag,
        tagTone: replayTagTone,
        extraTag: replayExtraTag,
        desc: "静默拦截并复用同参数调用结果，防止网关抖动造成重读、双写或重复派发。",
        defaultOpen: false,
        master: {
          kind: "batch-switch",
          label: "启用重复调用去重",
          checked: replayOn,
          disabled: locked,
          onPatch: {
            replayMode: "all",
            readReplayMode: "replay",
            sideEffectPolicy: "fold",
          },
          offPatch: {
            replayMode: "off",
            readReplayMode: "off",
            sideEffectPolicy: "off",
          },
        },
        bodyMuted: locked || (!replayOn && !replayAnnotateOnly),
        bodyNote: !locked && replayAnnotateOnly
          ? "当前仅开启读类重复警告（不会跳过执行或回放缓存）；打开右上角开关可恢复去重。"
          : (!locked && !replayOn
            ? "重复调用去重已关闭，打开右上角开关后可调整以下子策略。"
            : null),
        controls: [
          {
            field: "replayMode",
            kind: "select",
            options: REPLAY_MODES,
            value: replayMode,
            label: "链式重放",
            tag: null,
            desc: "连续相同调用达到触发次数后，直接返回缓存结果。",
            disabled: locked || !replayOn,
          },
          {
            field: "replayAfter",
            kind: "number",
            min: 2,
            unit: "次",
            value: pick(value && value.replayAfter, 2),
            label: "触发次数",
            tag: null,
            desc: "仅作用于链式重放，最小 2 次。",
            disabled: locked || !replayOn || replayMode === "off",
          },
          {
            field: "readReplayMode",
            kind: "select",
            options: READ_REPLAY_MODES,
            value: readReplayMode,
            label: "读类窗口回放",
            tag: null,
            desc: "同一窗口内跨步骤重复读取（如 A-B-A）；不受触发次数影响。",
            disabled: locked || (!replayOn && !replayAnnotateOnly),
          },
          {
            field: "sideEffectPolicy",
            kind: "select",
            options: SIDE_EFFECT_MODES,
            value: sideEffectPolicy,
            label: "副作用折叠",
            tag: null,
            desc: "同回合内重复的命令、写文件或派发只执行首次；不受触发次数影响。",
            disabled: locked || !replayOn,
          },
        ],
      },
      {
        key: "fallback",
        title: "残缺续走",
        tag: "TURN_END 协议常驻",
        tagTone: "muted",
        extraTag: fallbackOverrides > 0 ? `已自定义 ${fallbackOverrides} 项` : null,
        desc: "模型未打收尾标记且未调用工具时，自动补一次 turn_continue 把它拉起来。",
        defaultOpen: false,
        master: {
          kind: "switch",
          field: "fallbackContinue",
          label: "启用续走",
          checked: fallbackOn,
          disabled: locked,
        },
        bodyMuted: locked || !fallbackOn,
        bodyNote: !locked && !fallbackOn
          ? "残缺续走已关闭，关闭后已立即注销 turn_continue 工具。"
          : null,
        controls: [
          {
            field: "fallbackMaxPerTurn",
            kind: "number",
            min: 1,
            unit: "次",
            value: pick(value && value.fallbackMaxPerTurn, 3),
            label: "每回合上限",
            tag: null,
            desc: "单回合最多注入次数，超限后报错并交由人工处理。",
            disabled: locked || !fallbackOn,
          },
        ],
      },
      {
        key: "advanced",
        title: "高级",
        tag: advancedOverrides > 0 ? `已自定义 ${advancedOverrides} 项` : null,
        tagTone: advancedOverrides > 0 ? "accent" : null,
        desc: "排查日志与默认例外；平时保持默认即可。",
        defaultOpen: false,
        master: null,
        bodyMuted: locked,
        bodyNote: null,
        controls: [
          {
            field: "receiptCheck",
            kind: "select",
            options: RECEIPT_MODES,
            value: pick(value && value.receiptCheck, "annotate"),
            label: "看门狗遥测",
            tag: null,
            desc: "记录已结算但模型未收到的工具结果，不写入模型上下文。",
            disabled: locked,
          },
          {
            field: "replayExclude",
            kind: "textlist",
            value: formatToolList(replayExclude),
            current: replayExclude === DEFAULT_EXCLUDE ? DEFAULT_EXCLUDE.slice() : replayExclude,
            label: "排除名单",
            tag: null,
            desc: "名单内工具跳过重放与折叠（误删 turn_continue 或轮询工具可能影响正常流程）；每行一个，失焦自动保存。",
            disabled: locked,
          },
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Styles — DSH theme aliases only so light and dark themes both match.
// ---------------------------------------------------------------------------

const STYLE_ID = "dgs-settings-style";
const CSS = [
  ".dgs-settings{display:flex;flex-direction:column;max-width:760px;padding:8px 0;font-family:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}",
  ".dgs-settings .dgs-banner{margin:0 0 16px;padding:10px 14px;border:0.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 42%,transparent);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-state-warn-tertiary);font-size:12.5px;line-height:19px;color:var(--dsw-alias-state-warn-primary)}",

  /* 折叠卡片：参考工坊 CollapseCard，标题右侧放主开关，点击标题不误触开关 */
  ".dgs-settings .dgs-cards{display:flex;flex-direction:column;gap:12px}",
  ".dgs-settings .dgs-card{border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);overflow:hidden}",
  ".dgs-settings .dgs-card.is-advanced{margin-top:6px;background:transparent}",
  ".dgs-settings .dgs-card-head{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:15px 18px;transition:background 120ms ease}",
  ".dgs-settings .dgs-card-head:hover{background:var(--dsw-alias-interactive-bg-hover)}",
  ".dgs-settings .dgs-card-toggle{display:flex;align-items:flex-start;gap:10px;flex:1 1 auto;min-width:0;cursor:pointer;outline:none;border-radius:var(--dsw-radius-xs)}",
  ".dgs-settings .dgs-card-toggle:focus-visible{box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-link) 55%,transparent)}",
  ".dgs-settings .dgs-chevron{flex:none;width:12px;height:12px;margin-top:4px;color:var(--dsw-alias-label-tertiary);transition:transform 140ms ease,color 120ms ease}",
  ".dgs-settings .dgs-chevron.is-open{transform:rotate(90deg);color:var(--dsw-alias-label-secondary)}",
  ".dgs-settings .dgs-card-meta{display:flex;flex-direction:column;flex:1 1 auto;min-width:0}",
  ".dgs-settings .dgs-card-title{font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}",
  ".dgs-settings .dgs-card-desc{margin-top:3px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
  ".dgs-settings .dgs-card-body{padding:0 18px 4px 40px;border-top:0.5px solid var(--dsw-alias-border-l2)}",
  ".dgs-settings .dgs-card-body.is-muted .dgs-row{opacity:0.52}",
  ".dgs-settings .dgs-card-note{margin:12px 0 2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
  ".dgs-settings .dgs-card-master{flex:none;display:flex;align-items:center}",
  ".dgs-settings .dgs-card-master.is-disabled{opacity:0.45}",

  /* 卡片内行 */
  ".dgs-settings .dgs-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:13px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2)}",
  ".dgs-settings .dgs-row:last-child{border-bottom:0}",
  ".dgs-settings .dgs-row.is-stack{flex-direction:column;align-items:stretch;gap:10px;padding-bottom:14px}",
  ".dgs-settings .dgs-row.is-disabled .dgs-control-wrap{opacity:0.48}",
  ".dgs-settings .dgs-text{display:flex;flex-direction:column;flex:1 1 auto;min-width:0}",
  ".dgs-settings .dgs-label-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
  ".dgs-settings .dgs-label{font-size:13.5px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}",
  ".dgs-settings .dgs-tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l2)}",
  ".dgs-settings .dgs-tag.is-accent{color:color-mix(in srgb,var(--dsw-alias-link) 82%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-link) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-link) 32%,transparent)}",
  ".dgs-settings .dgs-desc{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
  ".dgs-settings .dgs-control-wrap{flex:none;display:flex;align-items:center;gap:8px}",
  ".dgs-settings .dgs-row.is-stack .dgs-control-wrap{width:100%;display:block}",
  ".dgs-settings .dgs-field-err{margin-top:4px;font-size:12px;line-height:16px;color:var(--dsw-alias-state-error-primary);text-align:right}",

  /* 控件 */
  ".dgs-settings .dgs-switch{position:relative;flex:none;display:inline-flex;align-items:center;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer;transition:background 140ms ease}",
  ".dgs-settings .dgs-switch[aria-checked='true']{background:var(--dsw-alias-link)}",
  ".dgs-settings .dgs-switch::after{content:'';width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,0.22);transition:transform 140ms ease}",
  ".dgs-settings .dgs-switch[aria-checked='true']::after{transform:translateX(16px)}",
  ".dgs-settings .dgs-switch:disabled{cursor:not-allowed}",
  ".dgs-settings .dgs-pick{position:relative;display:inline-flex;align-items:center}",
  ".dgs-settings .dgs-pick::after{content:'\\25BE';position:absolute;right:9px;top:50%;transform:translateY(-50%);font-size:9px;line-height:1;color:var(--dsw-alias-label-tertiary);pointer-events:none}",
  ".dgs-settings .dgs-select{appearance:none;-webkit-appearance:none;min-width:128px;height:30px;padding:0 26px 0 10px;border-radius:var(--dsw-radius-xs);border:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;outline:none}",
  ".dgs-settings .dgs-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
  ".dgs-settings .dgs-select:focus-visible{border-color:var(--dsw-alias-link)}",
  ".dgs-settings .dgs-select:disabled{cursor:not-allowed}",
  ".dgs-settings .dgs-select option{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}",
  ".dgs-settings .dgs-stepper{display:inline-flex;align-items:stretch;height:30px;border-radius:var(--dsw-radius-xs);border:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-2);overflow:hidden}",
  ".dgs-settings .dgs-stepper.is-invalid{border-color:var(--dsw-alias-state-error-primary)}",
  ".dgs-settings .dgs-step-btn{width:26px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:14px;line-height:1;cursor:pointer;display:grid;place-items:center}",
  ".dgs-settings .dgs-step-btn:first-child{border-right:0.5px solid var(--dsw-alias-border-l2)}",
  ".dgs-settings .dgs-step-btn:last-child{border-left:0.5px solid var(--dsw-alias-border-l2)}",
  ".dgs-settings .dgs-step-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
  ".dgs-settings .dgs-step-btn:disabled{cursor:not-allowed;opacity:0.4}",
  ".dgs-settings .dgs-num-input{width:46px;padding:0 4px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code);font-size:13px;font-variant-numeric:tabular-nums;text-align:center;outline:none}",
  ".dgs-settings .dgs-num-input:disabled{cursor:not-allowed}",
  ".dgs-settings .dgs-unit{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-left:2px}",
  ".dgs-settings .dgs-textlist{width:100%;min-height:112px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code);font-size:12.5px;line-height:1.65;resize:vertical;outline:none;box-sizing:border-box}",
  ".dgs-settings .dgs-textlist:focus{border-color:var(--dsw-alias-link)}",
  ".dgs-settings .dgs-textlist:disabled{cursor:not-allowed}",

  /* 底部 */
  ".dgs-settings .dgs-footer{margin-top:20px;padding-top:14px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;border-top:0.5px solid var(--dsw-alias-border-l2)}",
  ".dgs-settings .dgs-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);flex:1 1 260px}",
  ".dgs-settings .dgs-reset-btn{flex:none;appearance:none;background:transparent;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xs);color:var(--dsw-alias-label-secondary);padding:5px 12px;font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}",
  ".dgs-settings .dgs-reset-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
  ".dgs-settings .dgs-reset-btn:disabled{opacity:0.35;cursor:default}",
  ".dgs-settings .dgs-toast{position:fixed;left:50%;bottom:30px;transform:translate(-50%,0);margin:0;padding:7px 16px;border-radius:999px;background:var(--dsw-alias-toast-bg);color:var(--dsw-alias-toast-label);font-size:12.5px;line-height:19px;z-index:200;box-shadow:0 8px 24px rgba(0,0,0,0.4);pointer-events:none}",
  ".dgs-settings .dgs-error{margin:12px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",

  "@media (prefers-reduced-motion: reduce){.dgs-settings .dgs-switch,.dgs-settings .dgs-switch::after,.dgs-settings .dgs-chevron,.dgs-settings .dgs-card-head{transition:none}}",
].join("\n");

function ensureStyle() {
  if (typeof document === "undefined") return;
  const existing = document.getElementById(STYLE_ID);
  if (existing !== null) {
    if (existing.textContent !== CSS) existing.textContent = CSS;
    return;
  }
  const tag = document.createElement("style");
  tag.id = STYLE_ID;
  tag.textContent = CSS;
  document.head.appendChild(tag);
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function ChevronMark(props) {
  return react.createElement("svg", {
    className: props.open ? "dgs-chevron is-open" : "dgs-chevron",
    viewBox: "0 0 12 12",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.6",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }, react.createElement("path", { d: "M4.25 2.5 7.75 6l-3.5 3.5" }));
}

function SwitchControl(props) {
  return react.createElement("button", {
    type: "button",
    className: "dgs-switch",
    role: "switch",
    "aria-checked": props.checked === true,
    "aria-label": props.label,
    disabled: props.disabled === true,
    onClick: (event) => {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (props.disabled !== true) props.onWrite(!props.checked);
    },
  });
}

/** Invoke a control write callback and run `onFail` on sync false, throw, or rejection. */
function runWrite(onWrite, value, onFail) {
  if (typeof onWrite !== "function") return;
  let result;
  try {
    result = onWrite(value);
  } catch (error) {
    onFail();
    return;
  }
  if (result === false) {
    onFail();
    return;
  }
  if (result !== null && result !== undefined && typeof result.then === "function") {
    result.then((accepted) => {
      if (accepted === false) onFail();
    }, () => onFail());
  }
}

function preventBlur(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault();
}

function NumberControl(props) {
  const [draft, setDraft] = react.useState(String(props.value));
  const [invalid, setInvalid] = react.useState(false);
  const [writeState] = react.useState(() => ({ seq: 0, latestValue: props.value }));
  writeState.latestValue = props.value;
  react.useEffect(() => {
    writeState.seq += 1;
    setDraft(String(props.value));
    setInvalid(false);
  }, [props.value, props.resetTick, writeState]);
  const currentValid = isIntAtLeast(props.value, props.min);
  const disabled = props.disabled === true;
  const dispatchWrite = (next) => {
    const seq = ++writeState.seq;
    runWrite(props.onWrite, next, () => {
      if (writeState.seq === seq) {
        setDraft(String(writeState.latestValue));
        setInvalid(false);
      }
    });
  };
  const commit = () => {
    const trimmed = String(draft).trim();
    const raw = trimmed === "" ? NaN : Number(trimmed);
    if (isIntAtLeast(raw, props.min)) {
      setInvalid(false);
      if (raw !== props.value) dispatchWrite(raw);
    } else {
      setInvalid(true);
    }
  };
  const step = (delta) => {
    if (disabled) return;
    if (!isIntAtLeast(props.value, props.min)) {
      setInvalid(true);
      return;
    }
    const next = Math.max(props.min, props.value + delta);
    if (!isIntAtLeast(next, props.min)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(String(next));
    if (next !== props.value) dispatchWrite(next);
  };
  const stepper = react.createElement("div", {
    className: invalid ? "dgs-stepper is-invalid" : "dgs-stepper",
  },
  react.createElement("button", {
    type: "button",
    className: "dgs-step-btn",
    tabIndex: -1,
    "aria-label": `减少${props.label}`,
    disabled: disabled || !currentValid || props.value <= props.min,
    onMouseDown: preventBlur,
    onClick: () => step(-1),
  }, "−"),
  react.createElement("input", {
    type: "text",
    inputMode: "numeric",
    className: "dgs-num-input",
    value: draft,
    "aria-label": props.label,
    "aria-invalid": invalid ? "true" : undefined,
    title: invalid ? `请输入不小于 ${props.min} 的整数` : undefined,
    disabled,
    onChange: (event) => {
      writeState.seq += 1;
      setDraft(event.target.value);
    },
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.key === "Enter") commit();
      else if (event.key === "ArrowUp" && !disabled) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        step(1);
      } else if (event.key === "ArrowDown" && !disabled && currentValid && props.value > props.min) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        step(-1);
      }
    },
  }),
  react.createElement("button", {
    type: "button",
    className: "dgs-step-btn",
    tabIndex: -1,
    "aria-label": `增加${props.label}`,
    disabled,
    onMouseDown: preventBlur,
    onClick: () => step(1),
  }, "+"));

  const wrap = react.createElement("div", { className: "dgs-control-wrap" },
    stepper,
    props.unit ? react.createElement("span", { className: "dgs-unit" }, props.unit) : null);

  if (!invalid) return wrap;
  return react.createElement("div", null,
    wrap,
    react.createElement("div", { className: "dgs-field-err" }, `请输入不小于 ${props.min} 的整数`));
}

function TextListControl(props) {
  const [draft, setDraft] = react.useState(props.value);
  const [writeState] = react.useState(() => ({ seq: 0, latestValue: props.value }));
  writeState.latestValue = props.value;
  react.useEffect(() => {
    writeState.seq += 1;
    setDraft(props.value);
  }, [props.value, props.resetTick, writeState]);
  const commit = () => {
    const names = parseToolList(draft);
    // Compare against the snapshot ARRAY (`props.current`), never the
    // formatted string, so an unchanged blur never writes an override.
    if (!textListEquals(names, props.current)) {
      const seq = ++writeState.seq;
      runWrite(props.onWrite, names, () => {
        if (writeState.seq === seq) setDraft(writeState.latestValue);
      });
    }
  };
  return react.createElement("textarea", {
    className: "dgs-textlist",
    value: draft,
    "aria-label": props.label,
    spellCheck: false,
    disabled: props.disabled === true,
    placeholder: "wait_agent\njob_output",
    onChange: (event) => {
      writeState.seq += 1;
      setDraft(event.target.value);
    },
    onBlur: commit,
  });
}

function SelectControl(props) {
  const labels = OPTION_LABELS[props.field] || {};
  return react.createElement("div", { className: "dgs-pick" },
    react.createElement("select", {
      className: "dgs-select",
      value: props.value,
      "aria-label": props.label,
      disabled: props.disabled === true,
      onChange: (event) => props.onWrite(event.target.value),
    }, props.options.map(option => react.createElement("option", { key: option, value: option }, labels[option] || option))));
}

function renderTag(text, tone, key) {
  return react.createElement("span", {
    key,
    className: tone === "accent" ? "dgs-tag is-accent" : "dgs-tag",
  }, text);
}

// ---------------------------------------------------------------------------
// The section component (slot content) — reads the shared settings mirror.
// ---------------------------------------------------------------------------

const NOOP_SUBSCRIBE = () => () => undefined;
const NULL_GET = () => null;
const UNDEF_GET = () => undefined;

function createFormRef() {
  const listeners = new Set();
  const ref = {
    current: undefined,
    subscribe(listener) {
      if (typeof listener !== "function") return () => undefined;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next) {
      if (ref.current === next) return;
      ref.current = next;
      for (const listener of Array.from(listeners)) {
        try { listener(); } catch (error) { report("表单订阅通知失败", error); }
      }
    },
  };
  return ref;
}

function SettingsSection(props) {
  ensureStyle();
  const holder = props.formRef;
  const holderSubscribe = react.useCallback(
    (listener) => (holder !== null && holder !== undefined && typeof holder.subscribe === "function"
      ? holder.subscribe(listener)
      : NOOP_SUBSCRIBE(listener)),
    [holder],
  );
  const holderGet = react.useCallback(
    () => (holder === undefined || holder === null ? UNDEF_GET() : holder.current),
    [holder],
  );
  const form = react.useSyncExternalStore(holderSubscribe, holderGet, holderGet);
  const binds = react.useMemo(() => (form === undefined || form === null ? null : {
    subscribe: (listener) => form.subscribe(listener),
    get: () => form.getSnapshot(),
  }), [form]);
  const snapshot = react.useSyncExternalStore(
    binds === null ? NOOP_SUBSCRIBE : binds.subscribe,
    binds === null ? NULL_GET : binds.get,
    binds === null ? NULL_GET : binds.get,
  );
  const [refused, setRefused] = react.useState(false);
  const [toast, setToast] = react.useState(null);
  const [openMap, setOpenMap] = react.useState(() => ({}));
  const [resetTick, setResetTick] = react.useState(0);
  const [toastState] = react.useState(() => ({ timer: null, mounted: true, lastReplayPolicy: null }));

  react.useEffect(() => {
    toastState.mounted = true;
    return () => {
      toastState.mounted = false;
      if (toastState.timer !== null) {
        clearTimeout(toastState.timer);
        toastState.timer = null;
      }
    };
  }, [toastState]);

  const clearToast = react.useCallback(() => {
    if (toastState.timer !== null) {
      clearTimeout(toastState.timer);
      toastState.timer = null;
    }
    if (toastState.mounted) setToast(null);
  }, [toastState]);

  const failWrite = react.useCallback(() => {
    clearToast();
    if (toastState.mounted) setRefused(true);
  }, [clearToast, toastState]);

  const write = react.useCallback((field, value) => {
    if (form === undefined || form === null) return Promise.resolve(false);
    if (toastState.mounted) setRefused(false);
    let request;
    try {
      request = Promise.resolve(form.set(field, value));
    } catch (error) {
      failWrite();
      return Promise.resolve(false);
    }
    return request.then((accepted) => {
      if (accepted === false) {
        failWrite();
        return false;
      }
      return true;
    }, () => {
      failWrite();
      return false;
    });
  }, [form, failWrite, toastState]);

  const writeBatch = react.useCallback((patch) => {
    if (form === undefined || form === null) return Promise.resolve(false);
    const entries = Object.entries(patch || {});
    if (entries.length === 0) return Promise.resolve(false);
    if (toastState.mounted) setRefused(false);
    let request;
    try {
      request = typeof form.mutate === "function"
        ? Promise.resolve(form.mutate(entries.map(([field, value]) => ({ op: "set", path: [field], value }))))
        : Promise.all(entries.map(([field, value]) => form.set(field, value))).then(results => results.every(r => r !== false));
    } catch (error) {
      failWrite();
      return Promise.resolve(false);
    }
    return request.then((accepted) => {
      if (accepted === false) {
        failWrite();
        return false;
      }
      return true;
    }, () => {
      failWrite();
      return false;
    });
  }, [form, failWrite, toastState]);

  const resetAll = react.useCallback((fields) => {
    if (form === undefined || form === null || fields.length === 0) return Promise.resolve(false);
    if (toastState.mounted) setRefused(false);
    let request;
    try {
      request = typeof form.mutate === "function"
        ? Promise.resolve(form.mutate(fields.map(field => ({ op: "unset", path: [field] }))))
        : Promise.all(fields.map(field => form.unset(field))).then(results => results.every(r => r !== false));
    } catch (error) {
      failWrite();
      return Promise.resolve(false);
    }
    return request.then((accepted) => {
      if (accepted === false) {
        failWrite();
        return false;
      }
      if (toastState.mounted) {
        toastState.lastReplayPolicy = null;
        setResetTick(tick => tick + 1);
        setToast("已恢复默认配置");
        if (toastState.timer !== null) clearTimeout(toastState.timer);
        toastState.timer = setTimeout(() => {
          toastState.timer = null;
          if (toastState.mounted) setToast(null);
        }, 1200);
      }
      return true;
    }, () => {
      failWrite();
      return false;
    });
  }, [form, failWrite, toastState]);

  if (binds === null || snapshot === null || snapshot.status === "loading") {
    return react.createElement("div", { className: "dgs-settings" },
      react.createElement("p", { className: "dgs-note" }, "正在读取配置…"));
  }
  if (snapshot.status === "unavailable") {
    return react.createElement("div", { className: "dgs-settings" },
      react.createElement("p", { className: "dgs-note" },
        "当前 DSH 未暴露网关稳态仪配置，请确认插件已安装并在重装后重启过。"));
  }

  const model = deriveGroups(snapshot.value, snapshot.user, { writable: snapshot.writable });
  const resetFields = overriddenFields(snapshot.value, snapshot.user);
  const currentReplayPolicy = {
    replayMode: pick(snapshot.value && snapshot.value.replayMode, "all"),
    readReplayMode: pick(snapshot.value && snapshot.value.readReplayMode, "replay"),
    sideEffectPolicy: pick(snapshot.value && snapshot.value.sideEffectPolicy, "fold"),
  };
  if (currentReplayPolicy.replayMode !== "off"
    || currentReplayPolicy.readReplayMode === "replay"
    || currentReplayPolicy.sideEffectPolicy !== "off") {
    toastState.lastReplayPolicy = currentReplayPolicy;
  }
  const children = [];

  if (model.banner !== null) {
    children.push(react.createElement("p", { key: "banner", className: "dgs-banner", role: "status" }, model.banner));
  }

  const cards = model.groups.map((group) => {
    const isOpen = Object.prototype.hasOwnProperty.call(openMap, group.key)
      ? openMap[group.key] === true
      : group.defaultOpen === true;
    const bodyId = `dgs-card-body-${group.key}`;
    const toggleOpen = () => setOpenMap(prev => ({ ...prev, [group.key]: !isOpen }));

    const titleKids = [react.createElement("span", { key: "title", className: "dgs-card-title" }, group.title)];
    if (group.tag) titleKids.push(renderTag(group.tag, group.tagTone, "tag"));
    if (group.extraTag) titleKids.push(renderTag(group.extraTag, "accent", "extra"));

    const toggleZone = react.createElement("div", {
      key: "toggle",
      className: "dgs-card-toggle",
      role: "button",
      tabIndex: 0,
      "aria-expanded": isOpen,
      "aria-controls": bodyId,
      onClick: toggleOpen,
      onKeyDown: (event) => {
        if (event.key === "Enter" || event.key === " ") {
          if (typeof event.preventDefault === "function") event.preventDefault();
          toggleOpen();
        }
      },
    },
    react.createElement(ChevronMark, { open: isOpen }),
    react.createElement("div", { className: "dgs-card-meta" },
      react.createElement("div", { className: "dgs-label-line" }, ...titleKids),
      group.desc ? react.createElement("div", { className: "dgs-card-desc" }, group.desc) : null));

    const headKids = [toggleZone];
    if (group.master !== null) {
      const m = group.master;
      const onMasterWrite = m.kind === "batch-switch"
        ? (nextOn) => {
          if (nextOn) {
            return writeBatch(toastState.lastReplayPolicy || m.onPatch);
          }
          toastState.lastReplayPolicy = currentReplayPolicy;
          return writeBatch(m.offPatch);
        }
        : (nextOn) => write(m.field, nextOn);
      headKids.push(react.createElement("div", {
        key: "master",
        className: m.disabled ? "dgs-card-master is-disabled" : "dgs-card-master",
      }, react.createElement(SwitchControl, {
        key: m.kind === "batch-switch" ? `${group.key}-master` : m.field,
        checked: m.checked === true,
        label: m.label,
        disabled: m.disabled === true,
        onWrite: onMasterWrite,
      })));
    }

    const bodyKids = [];
    if (group.bodyNote) {
      bodyKids.push(react.createElement("p", { key: "note", className: "dgs-card-note" }, group.bodyNote));
    }
    for (const control of group.controls) {
      const onWrite = (value) => write(control.field, value);
      const body = control.kind === "switch"
        ? react.createElement(SwitchControl, { key: control.field, checked: control.value === true, label: control.label, disabled: control.disabled, onWrite })
        : control.kind === "number"
          ? react.createElement(NumberControl, { key: control.field, value: control.value, min: control.min, unit: control.unit, label: control.label, disabled: control.disabled, resetTick, onWrite })
          : control.kind === "textlist"
            ? react.createElement(TextListControl, { key: control.field, value: control.value, current: control.current, label: control.label, disabled: control.disabled, resetTick, onWrite })
            : react.createElement(SelectControl, { key: control.field, field: control.field, value: control.value, options: control.options, label: control.label, disabled: control.disabled, onWrite });

      const labelKids = [react.createElement("span", { key: "label", className: "dgs-label" }, control.label)];
      if (control.tag) labelKids.push(renderTag(control.tag, null, "tag"));
      const textCol = react.createElement("div", { key: "text", className: "dgs-text" },
        react.createElement("div", { key: "line", className: "dgs-label-line" }, ...labelKids),
        control.desc ? react.createElement("div", { key: "desc", className: "dgs-desc" }, control.desc) : null);
      const ctrlWrap = control.kind === "number"
        ? body
        : react.createElement("div", { key: "ctrl", className: "dgs-control-wrap" }, body);

      const rowClass = "dgs-row"
        + (control.kind === "textlist" ? " is-stack" : "")
        + (control.disabled ? " is-disabled" : "");
      bodyKids.push(react.createElement("div", { key: control.field, className: rowClass }, textCol, ctrlWrap));
    }

    const cardKids = [react.createElement("div", { key: "head", className: "dgs-card-head" }, ...headKids)];
    if (isOpen) {
      cardKids.push(react.createElement("div", {
        key: "body",
        id: bodyId,
        className: group.bodyMuted ? "dgs-card-body is-muted" : "dgs-card-body",
      }, ...bodyKids));
    }

    return react.createElement("section", {
      key: group.key,
      className: group.key === "advanced" ? "dgs-card is-advanced" : "dgs-card",
      "data-section": group.key,
    }, ...cardKids);
  });

  children.push(react.createElement("div", { key: "cards", className: "dgs-cards" }, ...cards));

  if (refused) {
    children.push(react.createElement("p", { key: "refused", className: "dgs-error", role: "alert" },
      "保存失败：设置服务拒绝了此次修改，已恢复为当前值。"));
  }

  children.push(react.createElement("div", { key: "footer", className: "dgs-footer" },
    react.createElement("p", { key: "note", className: "dgs-note" },
      "改动立即生效；DGS_DISABLE=1 环境变量优先于此页。"),
    react.createElement("button", {
      key: "reset",
      type: "button",
      className: "dgs-reset-btn",
      disabled: model.allDisabled || resetFields.length === 0,
      onMouseDown: preventBlur,
      onClick: () => resetAll(resetFields),
    }, "恢复默认")));

  if (toast !== null) {
    children.push(react.createElement("p", { key: "toast", className: "dgs-toast", role: "status" }, toast));
  }

  return react.createElement("div", { className: "dgs-settings" }, ...children);
}

// ---------------------------------------------------------------------------
// apply — register the settings.section slot; configForms attaches when the
// settings base arrives (inject edge orders it, late arrival still wires).
// ---------------------------------------------------------------------------

function apply(ctx) {
  const formRef = createFormRef();
  injectAt(ctx, ["configForms"], "设置镜像未挂载", (owner) => {
    const forms = serviceAt(owner, "configForms");
    if (forms === undefined || typeof forms.get !== "function") return;
    serveOn(owner, () => {
      let next;
      try { next = forms.get(NS) ?? undefined; } catch (error) { report("配置表单读取失败", error); }
      formRef.set(next);
      return () => {
        if (formRef.current === next) formRef.set(undefined);
      };
    }, "dsh-gateway-stabilizer 配置镜像");
  });
  injectAt(ctx, ["slots"], "设置分区未挂载", (owner) => {
    const slots = serviceAt(owner, "slots");
    if (slots === undefined || typeof slots.inject !== "function" || typeof slots.register !== "function") return;
    serveOn(owner, () => slots.inject(SECTION_SLOT, () => slots.register({
      name: SECTION_SLOT,
      id: NS,
      order: SECTION_ORDER,
      label: () => SECTION_LABEL,
      inject: () => ({ formRef }),
    }, SettingsSection)), "dsh-gateway-stabilizer 设置分区");
  });
}

exports.apply = apply;
exports.NS = NS;
exports.SECTION_LABEL = SECTION_LABEL;
exports.DEFAULT_CFG = DEFAULT_CFG;
exports.REPLAY_POLICY_FIELDS = REPLAY_POLICY_FIELDS;
exports.OPTION_LABELS = OPTION_LABELS;
exports.deriveGroups = deriveGroups;
exports.overriddenFields = overriddenFields;
exports.parseToolList = parseToolList;
exports.formatToolList = formatToolList;
exports.textListEquals = textListEquals;
exports.isIntAtLeast = isIntAtLeast;
exports.SettingsSection = SettingsSection;

return module.exports; } });
