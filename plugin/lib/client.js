/* @local/tool-ledger-guard — 设置页客户端半侧（v3.6.1）。
 *
 * 手写、免构建、零新增运行时依赖的 DSH client 模块：lazy-CJS factory 格式
 * （注册进 window.__ModuleLoader__，页面按需物化），React 取自 DSH 共享模块
 * 表，不打包副本；配置读写只走 ctx.configForms（设置服务共享镜像，宿主
 * 校验完整 Config、volatile 字段热提交），不依赖 DSH 私有源码路径。
 *
 * 职责只有展示与提交：读当前 profile 的 volatile 字段、渲染 5 组控件、
 * 把编辑写回设置层；依赖关系（TURN_END off ⇒ 续走不可用等）与环境变量
 * 启动级优先（envLockV3 / envV3Mode / envLockDisable，由挂载行启动表达式
 * 维护）如实呈现，运行时联动仍由插件主逻辑强制。纯函数（deriveGroups 等）
 * 单独导出供离线测试驱动，不依赖 DOM。
 */
window.__ModuleLoader__.load({ id: "@local/tool-ledger-guard", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
const react = require("react");

const NS = "tool-ledger-guard";
const SECTION_SLOT = "settings.section";
const SECTION_ORDER = 70;
const SECTION_LABEL = "工具护栏";

const V3_MODES = ["off", "shadow", "active"];
const REPLAY_MODES = ["all", "mutating", "off"];
const READ_REPLAY_MODES = ["replay", "annotate", "off"];
const SIDE_EFFECT_MODES = ["fold", "off"];
const RECEIPT_MODES = ["annotate", "off"];

const OPTION_LABELS = {
  v3Mode: {
    off: "关闭 (off)",
    shadow: "仅记录 (shadow)",
    active: "主动续写 (active)",
  },
  replayMode: {
    all: "全部工具 (all)",
    mutating: "仅写与命令 (mutating)",
    off: "关闭 (off)",
  },
  readReplayMode: {
    replay: "回放缓存 (replay)",
    annotate: "仅标注警告 (annotate)",
    off: "关闭 (off)",
  },
  sideEffectPolicy: {
    fold: "折叠 (fold)",
    off: "关闭 (off)",
  },
  receiptCheck: {
    annotate: "记录日志 (annotate)",
    off: "关闭 (off)",
  },
};

const DEFAULT_EXCLUDE = [
  "wait_agent", "job_output", "job_list", "job_kill",
  "terminal_read", "terminal_send", "terminal_signal",
  "user_terminal_read", "ask_user_question",
  "turn_continue",
];

const DEFAULT_CFG = {
  v3Mode: "shadow",
  fallbackContinue: true,
  fallbackMaxPerTurn: 3,
  replayMode: "all",
  replayAfter: 2,
  readReplayMode: "replay",
  sideEffectPolicy: "fold",
  replayExclude: DEFAULT_EXCLUDE,
  receiptCheck: "annotate",
  declarationLint: true,
  autoNudge: true,
};

const EDITABLE_FIELDS = Object.keys(DEFAULT_CFG);

function report(what, error) {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`@local/tool-ledger-guard: ${what}：${message}`);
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
    return Array.isArray(value) && textListEquals(value, def);
  }
  return pick(value, def) === def;
}

/** Fields that either differ from schema defaults or have an explicit user override. */
function overriddenFields(value, userLayer) {
  const userObj = userLayer !== null && typeof userLayer === "object" && !Array.isArray(userLayer)
    ? userLayer
    : null;
  return EDITABLE_FIELDS.filter((field) => {
    if (userObj !== null && Object.prototype.hasOwnProperty.call(userObj, field)) return true;
    return !valueEqualsDefault(field, value ? value[field] : undefined);
  });
}

function isDefaultValue(value, userLayer) {
  return overriddenFields(value, userLayer).length === 0;
}

/**
 * Derive the 5 control groups from the volatile snapshot value. Dependency
 * and env facts are DISPLAY-only: the plugin's own seams enforce them at
 * runtime; this page only tells the truth about what is in charge.
 */
function deriveGroups(value) {
  const allOff = pick(value && value.envLockDisable, false) === true;
  const envV3 = pick(value && value.envLockV3, false) === true;
  const envMode = envV3 ? String(pick(value && value.envV3Mode, "")).trim().toLowerCase() : "";
  const effectiveV3 = envV3 && V3_MODES.includes(envMode) ? envMode : pick(value && value.v3Mode, "shadow");
  const v3Off = effectiveV3 === "off";
  const fallbackOn = pick(value && value.fallbackContinue, true) === true;
  const replayMode = pick(value && value.replayMode, "all");
  const lintOn = pick(value && value.declarationLint, true) === true;

  return {
    allDisabled: allOff,
    banner: allOff
      ? "TLG_DISABLE=1 已在启动时整体停用插件（零监听）：本页改动不改变生效值；unset 该环境变量并重启 DSH 后恢复。"
      : null,
    groups: [
      {
        key: "turn-end",
        title: "TURN_END 协议",
        tag: null,
        desc: null,
        controls: [{
          field: "v3Mode",
          kind: "select",
          options: V3_MODES,
          value: effectiveV3,
          label: "协议模式",
          tag: envV3 ? "环境变量锁定" : null,
          desc: envV3
            ? `TLG_V3 环境变量已设置：当前生效 ${effectiveV3}（由环境变量决定），此处修改不影响生效值。`
            : "控制回合收尾标记协议。关闭后，残缺续走会同时停用。",
          disabled: allOff || envV3,
        }],
      },
      {
        key: "fallback",
        title: "残缺续走",
        tag: v3Off ? "依赖 TURN_END 协议" : null,
        desc: v3Off ? "依赖 TURN_END 协议：协议为 off 时残缺续走不注入。" : null,
        controls: [
          {
            field: "fallbackContinue",
            kind: "switch",
            value: fallbackOn,
            label: "启用残缺续走",
            tag: null,
            desc: "模型未发起工具调用也未正常收尾时，自动注入一次 turn_continue 恢复调用。关闭后立即注销该工具。",
            disabled: allOff || v3Off,
          },
          {
            field: "fallbackMaxPerTurn",
            kind: "number",
            min: 1,
            unit: "次",
            value: pick(value && value.fallbackMaxPerTurn, 3),
            label: "每回合注入上限",
            tag: null,
            desc: "单个回合内最多注入的恢复次数，超过后以错误结束并交由操作者处理。",
            disabled: allOff || v3Off || !fallbackOn,
          },
        ],
      },
      {
        key: "replay",
        title: "同签名重放",
        tag: null,
        desc: "触发次数只约束链式重放；排除名单同时约束链式重放、读类窗口回放与副作用折叠；三者全部设为 off 时同签名重复调用全部真实执行。",
        controls: [
          {
            field: "replayMode",
            kind: "select",
            options: REPLAY_MODES,
            value: replayMode,
            label: "链式重放",
            tag: null,
            desc: "连续发起参数完全相同的调用达到触发次数后，直接返回缓存结果而不重复执行。",
            disabled: allOff,
          },
          {
            field: "replayAfter",
            kind: "number",
            min: 2,
            unit: "次",
            value: pick(value && value.replayAfter, 2),
            label: "链式触发次数",
            tag: null,
            desc: "仅约束链式重放，连续相同调用达到该次数时开始回放缓存（整数 ≥ 2）。",
            disabled: allOff || replayMode === "off",
          },
          {
            field: "readReplayMode",
            kind: "select",
            options: READ_REPLAY_MODES,
            value: pick(value && value.readReplayMode, "replay"),
            label: "读类窗口回放",
            tag: null,
            desc: "同一时间窗口内跨步骤的重复读取（如 A-B-A）。不受触发次数影响。",
            disabled: allOff,
          },
          {
            field: "sideEffectPolicy",
            kind: "select",
            options: SIDE_EFFECT_MODES,
            value: pick(value && value.sideEffectPolicy, "fold"),
            label: "副作用折叠",
            tag: null,
            desc: "同一回合内重复的命令、写文件或任务派发只执行首次。不受触发次数影响。",
            disabled: allOff,
          },
          {
            field: "replayExclude",
            kind: "textlist",
            value: formatToolList(pick(value && value.replayExclude, [])),
            current: pick(value && value.replayExclude, []),
            label: "排除名单",
            tag: null,
            desc: "名单内的工具跳过重放与折叠，每次都真实执行（每行一个工具名，失焦自动保存）。",
            disabled: allOff,
          },
        ],
      },
      {
        key: "watchdog",
        title: "看门狗遥测",
        tag: null,
        desc: null,
        controls: [{
          field: "receiptCheck",
          kind: "select",
          options: RECEIPT_MODES,
          value: pick(value && value.receiptCheck, "annotate"),
          label: "遥测模式",
          tag: null,
          desc: "检测已结算但模型未收到的工具结果，仅写入操作者日志，不向模型上下文写入内容。",
          disabled: allOff,
        }],
      },
      {
        key: "declaration",
        title: "宣告尾检查",
        tag: null,
        desc: null,
        controls: [
          {
            field: "declarationLint",
            kind: "switch",
            value: lintOn,
            label: "启用宣告尾检查",
            tag: null,
            desc: "检查模型宣告将要执行操作却未发起工具调用的收尾，并注入一次性约束提示。",
            disabled: allOff,
          },
          {
            field: "autoNudge",
            kind: "switch",
            value: pick(value && value.autoNudge, true),
            label: "自动提醒",
            tag: !allOff && !v3Off ? "暂不生效" : null,
            desc: !allOff && !v3Off
              ? "TURN_END 非 off 时自动提醒被主逻辑停用（协议自身接管收尾提醒），此开关暂不生效。"
              : "检出宣告未执行时限频续写 steer 提醒；关闭宣告尾检查后同样不触发。",
            disabled: allOff || !v3Off || !lintOn,
          },
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Styles — DSH theme aliases only so light and dark themes both match.
// ---------------------------------------------------------------------------

const STYLE_ID = "tlg-settings-style";
const CSS = [
  ".tlg-settings{display:flex;flex-direction:column;max-width:720px;padding:6px 0 8px;font-family:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}",
  ".tlg-settings .tlg-banner{margin:0 0 18px;padding:10px 14px;border:0.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,transparent);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-state-warn-tertiary);font-size:12.5px;line-height:19px;color:var(--dsw-alias-state-warn-primary)}",
  ".tlg-settings .tlg-section{display:flex;flex-direction:column}",
  ".tlg-settings .tlg-section + .tlg-section{margin-top:26px}",
  ".tlg-settings .tlg-section-head{display:flex;align-items:center;gap:10px;padding-bottom:8px;border-bottom:0.5px solid var(--dsw-alias-border-l2)}",
  ".tlg-settings .tlg-section-title{font-size:13px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:0.01em}",
  ".tlg-settings .tlg-section-desc{margin:10px 0 2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
  ".tlg-settings .tlg-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:14px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2)}",
  ".tlg-settings .tlg-row.is-stack{flex-direction:column;align-items:stretch;gap:10px}",
  ".tlg-settings .tlg-row.is-disabled .tlg-control-wrap{opacity:0.45}",
  ".tlg-settings .tlg-text{display:flex;flex-direction:column;flex:1 1 auto;min-width:0}",
  ".tlg-settings .tlg-label-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
  ".tlg-settings .tlg-label{font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}",
  ".tlg-settings .tlg-tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l2)}",
  ".tlg-settings .tlg-desc{margin-top:3px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
  ".tlg-settings .tlg-control-wrap{flex:none;display:flex;align-items:center;gap:8px}",
  ".tlg-settings .tlg-row.is-stack .tlg-control-wrap{width:100%;display:block}",
  ".tlg-settings .tlg-field-err{margin-top:4px;font-size:11.5px;line-height:16px;color:var(--dsw-alias-state-error-primary);text-align:right}",
  ".tlg-settings .tlg-switch{position:relative;flex:none;display:inline-flex;align-items:center;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer;transition:background 140ms ease}",
  ".tlg-settings .tlg-switch[aria-checked='true']{background:var(--dsw-alias-link)}",
  ".tlg-settings .tlg-switch::after{content:'';width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,0.22);transition:transform 140ms ease}",
  ".tlg-settings .tlg-switch[aria-checked='true']::after{transform:translateX(16px)}",
  ".tlg-settings .tlg-switch:disabled{cursor:not-allowed}",
  ".tlg-settings .tlg-pick{position:relative;display:inline-flex;align-items:center}",
  ".tlg-settings .tlg-pick::after{content:'\\25BE';position:absolute;right:9px;top:50%;transform:translateY(-50%);font-size:9px;line-height:1;color:var(--dsw-alias-label-tertiary);pointer-events:none}",
  ".tlg-settings .tlg-select{appearance:none;-webkit-appearance:none;min-width:156px;height:30px;padding:0 26px 0 10px;border-radius:var(--dsw-radius-xs);border:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;outline:none}",
  ".tlg-settings .tlg-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
  ".tlg-settings .tlg-select:focus-visible{border-color:var(--dsw-alias-link)}",
  ".tlg-settings .tlg-select:disabled{cursor:not-allowed}",
  ".tlg-settings .tlg-select option{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}",
  ".tlg-settings .tlg-stepper{display:inline-flex;align-items:stretch;height:30px;border-radius:var(--dsw-radius-xs);border:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);overflow:hidden}",
  ".tlg-settings .tlg-stepper.is-invalid{border-color:var(--dsw-alias-state-error-primary)}",
  ".tlg-settings .tlg-step-btn{width:26px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:14px;line-height:1;cursor:pointer;display:grid;place-items:center}",
  ".tlg-settings .tlg-step-btn:first-child{border-right:0.5px solid var(--dsw-alias-border-l2)}",
  ".tlg-settings .tlg-step-btn:last-child{border-left:0.5px solid var(--dsw-alias-border-l2)}",
  ".tlg-settings .tlg-step-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
  ".tlg-settings .tlg-step-btn:disabled{cursor:not-allowed;opacity:0.4}",
  ".tlg-settings .tlg-num-input{width:46px;padding:0 4px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code);font-size:13px;font-variant-numeric:tabular-nums;text-align:center;outline:none}",
  ".tlg-settings .tlg-num-input:disabled{cursor:not-allowed}",
  ".tlg-settings .tlg-unit{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-left:2px}",
  ".tlg-settings .tlg-textlist{width:100%;min-height:112px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code);font-size:12.5px;line-height:1.65;resize:vertical;outline:none;box-sizing:border-box}",
  ".tlg-settings .tlg-textlist:focus{border-color:var(--dsw-alias-link)}",
  ".tlg-settings .tlg-textlist:disabled{cursor:not-allowed}",
  ".tlg-settings .tlg-footer{margin-top:24px;padding-top:16px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}",
  ".tlg-settings .tlg-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);flex:1 1 260px}",
  ".tlg-settings .tlg-reset-btn{flex:none;appearance:none;background:transparent;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xs);color:var(--dsw-alias-label-secondary);padding:5px 12px;font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}",
  ".tlg-settings .tlg-reset-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
  ".tlg-settings .tlg-reset-btn:disabled{opacity:0.35;cursor:default}",
  ".tlg-settings .tlg-toast{position:fixed;left:50%;bottom:30px;transform:translate(-50%,0);margin:0;padding:7px 16px;border-radius:999px;background:var(--dsw-alias-toast-bg);color:var(--dsw-alias-toast-label);font-size:12.5px;line-height:19px;z-index:200;box-shadow:0 8px 24px rgba(0,0,0,0.4);pointer-events:none}",
  ".tlg-settings .tlg-error{margin:12px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",
].join("\n");

function ensureStyle() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID) !== null) return;
  const tag = document.createElement("style");
  tag.id = STYLE_ID;
  tag.textContent = CSS;
  document.head.appendChild(tag);
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function SwitchControl(props) {
  return react.createElement("button", {
    type: "button",
    className: "tlg-switch",
    role: "switch",
    "aria-checked": props.checked === true,
    "aria-label": props.label,
    disabled: props.disabled === true,
    onClick: () => { if (props.disabled !== true) props.onWrite(!props.checked); },
  });
}

function NumberControl(props) {
  const [draft, setDraft] = react.useState(String(props.value));
  const [invalid, setInvalid] = react.useState(false);
  react.useEffect(() => { setDraft(String(props.value)); setInvalid(false); }, [props.value]);
  const currentVal = Number(props.value);
  const disabled = props.disabled === true;
  const commit = () => {
    const trimmed = String(draft).trim();
    const raw = trimmed === "" ? NaN : Number(trimmed);
    if (isIntAtLeast(raw, props.min)) {
      setInvalid(false);
      if (raw !== props.value) props.onWrite(raw);
    } else {
      setInvalid(true);
    }
  };
  const step = (delta) => {
    if (disabled) return;
    const next = Math.max(props.min, currentVal + delta);
    setInvalid(false);
    setDraft(String(next));
    if (next !== props.value) props.onWrite(next);
  };
  const stepper = react.createElement("div", {
    className: invalid ? "tlg-stepper is-invalid" : "tlg-stepper",
  },
  react.createElement("button", {
    type: "button",
    className: "tlg-step-btn",
    "aria-label": `减少${props.label}`,
    disabled: disabled || currentVal <= props.min,
    onClick: () => step(-1),
  }, "−"),
  react.createElement("input", {
    type: "text",
    inputMode: "numeric",
    className: "tlg-num-input",
    value: draft,
    "aria-label": props.label,
    "aria-invalid": invalid ? "true" : undefined,
    title: invalid ? `请输入整数 ≥ ${props.min}` : undefined,
    disabled,
    onChange: (event) => setDraft(event.target.value),
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.key === "Enter") commit();
      else if (event.key === "ArrowUp" && !disabled) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        step(1);
      } else if (event.key === "ArrowDown" && !disabled && currentVal > props.min) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        step(-1);
      }
    },
  }),
  react.createElement("button", {
    type: "button",
    className: "tlg-step-btn",
    "aria-label": `增加${props.label}`,
    disabled,
    onClick: () => step(1),
  }, "+"));

  const wrap = react.createElement("div", { className: "tlg-control-wrap" },
    stepper,
    props.unit ? react.createElement("span", { className: "tlg-unit" }, props.unit) : null);

  if (!invalid) return wrap;
  return react.createElement("div", null,
    wrap,
    react.createElement("div", { className: "tlg-field-err" }, `请输入整数 ≥ ${props.min}`));
}

function TextListControl(props) {
  const [draft, setDraft] = react.useState(props.value);
  react.useEffect(() => { setDraft(props.value); }, [props.value]);
  const commit = () => {
    const names = parseToolList(draft);
    // Compare against the snapshot ARRAY (`props.current`), never the
    // formatted string, so an unchanged blur never writes an override.
    if (!textListEquals(names, props.current)) props.onWrite(names);
  };
  return react.createElement("textarea", {
    className: "tlg-textlist",
    value: draft,
    "aria-label": props.label,
    spellCheck: false,
    disabled: props.disabled === true,
    placeholder: "wait_agent\njob_output",
    onChange: (event) => setDraft(event.target.value),
    onBlur: commit,
  });
}

function SelectControl(props) {
  const labels = OPTION_LABELS[props.field] || {};
  return react.createElement("div", { className: "tlg-pick" },
    react.createElement("select", {
      className: "tlg-select",
      value: props.value,
      "aria-label": props.label,
      disabled: props.disabled === true,
      onChange: (event) => props.onWrite(event.target.value),
    }, props.options.map(option => react.createElement("option", { key: option, value: option }, labels[option] || option))));
}

// ---------------------------------------------------------------------------
// The section component (slot content) — reads the shared settings mirror.
// ---------------------------------------------------------------------------

/** Auto-hide handle for the reset toast (one toast at a time, like the mock). */
let toastTimer = null;

function SettingsSection(props) {
  ensureStyle();
  const holder = props.formRef;
  const form = holder === undefined || holder === null ? undefined : holder.current;
  const binds = react.useMemo(() => (form === undefined || form === null ? null : {
    subscribe: (listener) => form.subscribe(listener),
    get: () => form.getSnapshot(),
  }), [form]);
  const snapshot = react.useSyncExternalStore(
    binds === null ? () => () => undefined : binds.subscribe,
    binds === null ? () => null : binds.get,
    binds === null ? () => null : binds.get,
  );
  const [refused, setRefused] = react.useState(false);
  const [toast, setToast] = react.useState(null);

  const write = react.useCallback((field, value) => {
    if (form === undefined || form === null) return;
    setRefused(false);
    form.set(field, value).then((accepted) => {
      if (accepted === false) setRefused(true);
    }, () => setRefused(true));
  }, [form]);

  const resetAll = react.useCallback((fields) => {
    if (form === undefined || form === null || fields.length === 0) return;
    setRefused(false);
    const request = typeof form.mutate === "function"
      ? form.mutate(fields.map(field => ({ op: "unset", path: [field] })))
      : Promise.all(fields.map(field => form.unset(field))).then(results => results.every(r => r !== false));
    request.then((accepted) => {
      if (accepted === false) setRefused(true);
      else {
        // Success feedback per the design mock: one toast, auto-hidden after
        // 1200 ms; refusal keeps the error paragraph below.
        setToast("已恢复默认配置");
        if (toastTimer !== null) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastTimer = null; setToast(null); }, 1200);
      }
    }, () => setRefused(true));
  }, [form]);

  if (binds === null || snapshot === null || snapshot.status === "loading") {
    return react.createElement("div", { className: "tlg-settings" },
      react.createElement("p", { className: "tlg-note" }, "正在读取工具护栏的当前配置…"));
  }
  if (snapshot.status === "unavailable") {
    return react.createElement("div", { className: "tlg-settings" },
      react.createElement("p", { className: "tlg-note" },
        "当前连接的 DSH 没有把 tool-ledger-guard 作为可配置条目暴露给设置服务；请确认插件已安装、已启用且重装后重启过一次。"));
  }

  const model = deriveGroups(snapshot.value);
  const resetFields = overriddenFields(snapshot.value, snapshot.user);
  const children = [];

  if (model.banner !== null) {
    children.push(react.createElement("p", { key: "banner", className: "tlg-banner", role: "status" }, model.banner));
  }

  for (const group of model.groups) {
    const headKids = [react.createElement("span", { key: "title", className: "tlg-section-title" }, group.title)];
    if (group.tag) {
      headKids.push(react.createElement("span", { key: "tag", className: "tlg-tag" }, group.tag));
    }
    const sectionKids = [react.createElement("div", { key: "head", className: "tlg-section-head" }, ...headKids)];
    if (group.desc) {
      sectionKids.push(react.createElement("p", { key: "desc", className: "tlg-section-desc" }, group.desc));
    }
    for (const control of group.controls) {
      const onWrite = (value) => write(control.field, value);
      const body = control.kind === "switch"
        ? react.createElement(SwitchControl, { key: control.field, checked: control.value === true, label: control.label, disabled: control.disabled, onWrite })
        : control.kind === "number"
          ? react.createElement(NumberControl, { key: control.field, value: control.value, min: control.min, unit: control.unit, label: control.label, disabled: control.disabled, onWrite })
          : control.kind === "textlist"
            ? react.createElement(TextListControl, { key: control.field, value: control.value, current: control.current, label: control.label, disabled: control.disabled, onWrite })
            : react.createElement(SelectControl, { key: control.field, field: control.field, value: control.value, options: control.options, label: control.label, disabled: control.disabled, onWrite });

      const labelKids = [react.createElement("span", { key: "label", className: "tlg-label" }, control.label)];
      if (control.tag) {
        labelKids.push(react.createElement("span", { key: "tag", className: "tlg-tag" }, control.tag));
      }
      const textCol = react.createElement("div", { key: "text", className: "tlg-text" },
        react.createElement("div", { key: "line", className: "tlg-label-line" }, ...labelKids),
        control.desc ? react.createElement("div", { key: "desc", className: "tlg-desc" }, control.desc) : null);
      const ctrlWrap = control.kind === "number"
        ? body
        : react.createElement("div", { key: "ctrl", className: "tlg-control-wrap" }, body);

      const rowClass = "tlg-row"
        + (control.kind === "textlist" ? " is-stack" : "")
        + (control.disabled ? " is-disabled" : "");
      sectionKids.push(react.createElement("div", { key: control.field, className: rowClass }, textCol, ctrlWrap));
    }
    children.push(react.createElement("section", { key: group.key, className: "tlg-section", "data-section": group.key }, ...sectionKids));
  }

  if (refused) {
    children.push(react.createElement("p", { key: "refused", className: "tlg-error", role: "alert" },
      "未保存：设置服务拒绝了这次修改（值未通过校验或版本冲突），页面已回到宿主的当前值。"));
  }

  children.push(react.createElement("div", { key: "footer", className: "tlg-footer" },
    react.createElement("p", { key: "note", className: "tlg-note" },
      "改动保存到当前 profile 的插件配置并立即生效（volatile 热更新，无需重启）；TLG_V3 / TLG_DISABLE 为启动级环境变量，优先于此页。"),
    react.createElement("button", {
      key: "reset",
      type: "button",
      className: "tlg-reset-btn",
      disabled: model.allDisabled || resetFields.length === 0,
      onClick: () => resetAll(resetFields),
    }, "恢复默认")));

  if (toast !== null) {
    children.push(react.createElement("p", { key: "toast", className: "tlg-toast", role: "status" }, toast));
  }

  return react.createElement("div", { className: "tlg-settings" }, ...children);
}

// ---------------------------------------------------------------------------
// apply — register the settings.section slot; configForms attaches when the
// settings base arrives (inject edge orders it, late arrival still wires).
// ---------------------------------------------------------------------------

function apply(ctx) {
  const formRef = { current: undefined };
  injectAt(ctx, ["configForms"], "设置镜像未挂载", (owner) => {
    const forms = serviceAt(owner, "configForms");
    if (forms === undefined || typeof forms.get !== "function") return;
    try { formRef.current = forms.get(NS) ?? undefined; } catch (error) { report("配置表单读取失败", error); }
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
    }, SettingsSection)), "tool-ledger-guard 设置分区");
  });
}

exports.apply = apply;
exports.NS = NS;
exports.SECTION_LABEL = SECTION_LABEL;
exports.DEFAULT_CFG = DEFAULT_CFG;
exports.OPTION_LABELS = OPTION_LABELS;
exports.deriveGroups = deriveGroups;
exports.overriddenFields = overriddenFields;
exports.isDefaultValue = isDefaultValue;
exports.parseToolList = parseToolList;
exports.formatToolList = formatToolList;
exports.textListEquals = textListEquals;
exports.isIntAtLeast = isIntAtLeast;
exports.SettingsSection = SettingsSection;

return module.exports; } });
