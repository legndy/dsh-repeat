// constants.mjs — testbed 共享常量：路径根、DSH 版本钉与默认安装、任务/夹具文本、臂清单、续走可识别标记。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 本模块在 lib/ 子目录：TESTBED_DIR 回退一级 = tools/testbed/（原 HERE 的角色，
// 供 fakes.mjs 定位 fake-model.mjs / fake-gateway.mjs）。
const TESTBED_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(TESTBED_DIR, '..', '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugin');
const DSH_VERSION_PIN = '0.3.0-rc.3';
const DEFAULT_DSH_DIR = String.raw`C:\Users\inf_NAS\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh`;
const TASK_TEXT = 'Read the file fixture.txt in the current workspace and report its size in bytes.';
const FIXTURE_TEXT = [
  'testbed healthy-round fixture — deterministic content for @local/tool-ledger-guard A/B.',
  'The watchdog receipt is expected to name this read as settled-but-unseen when it misfires;',
  'the model-visible request and the session log must prove the result was settled and visible.',
].join('\n');
const ARMS = ['enabled', 'disabled'];
// v3.3.0 续走（第三解）的可识别标记，与 plugin/lib/fallback-continue.js 对齐。
const RECOVERY_TOOL = 'turn_continue';
const RECOVERY_CALL_PREFIX = 'tlg-continue-';
const RECOVERY_RESULT_TAG = '[tlg-continue-turn]';

export {
  TESTBED_DIR,
  REPO_ROOT,
  PLUGIN_DIR,
  DSH_VERSION_PIN,
  DEFAULT_DSH_DIR,
  TASK_TEXT,
  FIXTURE_TEXT,
  ARMS,
  RECOVERY_TOOL,
  RECOVERY_CALL_PREFIX,
  RECOVERY_RESULT_TAG,
};
