"use strict";

// UI 状态机测试：不依赖 jsdom / node-canvas，手写最小 DOM 桩，
// 在 vm 沙箱里按顺序跑 decay-core.js 与 decay-app.js，再模拟用户操作。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(new URL("..", import.meta.url).pathname, "..");
const SR = 48000;

function buildWav(samples, sampleRate = SR) {
  const dataLen = samples.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataLen, 40);
  let off = 44;
  for (const s of samples) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), off);
    off += 2;
  }
  return buf;
}

function makeTone({ durMs, tauMs, amp0, noise, strikeMs = 400, freq = 880, seed = 7 }) {
  const n = Math.round((durMs / 1000) * SR);
  const strike = Math.round((strikeMs / 1000) * SR);
  let rng = seed;
  const rnd = () => {
    rng = (rng * 1103515245 + 12345) & 0x7fffffff;
    return rng / 0x7fffffff - 0.5;
  };
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    out[i] = rnd() * 2 * noise;
    if (i >= strike) {
      const dt = (i - strike) / SR;
      out[i] += amp0 * Math.exp(-dt / (tauMs / 1000)) * Math.sin(2 * Math.PI * freq * t);
    }
  }
  return out;
}

class Ctx2dStub {
  constructor() {
    this.ops = [];
    Object.assign(this, {
      setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
      stroke() {}, fillText() {}, strokeStyle: "", fillStyle: "", lineWidth: 1, font: "",
    });
  }
}

class El {
  constructor(id) {
    this.id = id;
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.innerHTML = "";
    this.className = "";
    this.value = "";
    this.checked = false;
    this.clientWidth = 720;
    this.files = null;
    this.src = "";
    this.currentTime = 0;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, ev = {}) {
    for (const fn of this.listeners[type] || []) fn(Object.assign({ target: this }, ev));
  }
  getContext() { return new Ctx2dStub(); }
  getBoundingClientRect() { return { left: 0, width: 720 }; }
  removeAttribute() { this.src = ""; }
  load() {}
}

function makeSandbox() {
  const els = new Map();
  const document = {
    getElementById(id) {
      if (!els.has(id)) els.set(id, new El(id));
      return els.get(id);
    },
  };
  const listeners = { resize: [] };
  const sandbox = {
    document,
    console,
    setTimeout,
    Blob: class Blob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: { createObjectURL: () => "blob:fake", revokeObjectURL: () => {} },
    devicePixelRatio: 1,
    addEventListener: (t, fn) => listeners[t] && listeners[t].push(fn),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  return { sandbox, els, listeners };
}

function boot() {
  const { sandbox, els, listeners } = makeSandbox();
  const core = fs.readFileSync(path.join(ROOT, "app", "static", "js", "decay-core.js"), "utf8");
  const app = fs.readFileSync(path.join(ROOT, "app", "static", "js", "decay-app.js"), "utf8");
  vm.runInNewContext(core + "\n" + app, sandbox);
  // 模板里 auto-recompute 带 checked 属性，真实浏览器默认勾选；桩需对齐。
  els.get("auto-recompute").checked = true;
  // 模板里阈值输入默认 value="50"。
  els.get("min-shorten").value = "50";
  return { els, listeners };
}

async function loadFile(els, key, buf) {
  const input = els.get(key + "-file");
  input.files = [{ arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }];
  input.dispatch("change");
  await new Promise((r) => setTimeout(r, 0));
}

function clickWave(els, key, ratio) {
  els.get(key + "-canvas").dispatch("click", { clientX: ratio * 720 });
}

test("完整流程：载入→点标记→自动重算→压短判定", async () => {
  const { els } = boot();
  const soft = buildWav(makeTone({ durMs: 2600, tauMs: 420, amp0: 0.8, noise: 0.0008 }));
  const hard = buildWav(makeTone({ durMs: 2000, tauMs: 150, amp0: 0.8, noise: 0.0008 }));
  await loadFile(els, "soft", soft);
  await loadFile(els, "hard", hard);

  // 未标敲击点：判定挂起，且结束点跳听按钮禁用。
  assert.match(els.get("verdict").textContent, /挂起/);
  assert.equal(els.get("soft-seek-end").disabled, true);

  clickWave(els, "soft", 400 / 2600);
  clickWave(els, "hard", 400 / 2000);
  assert.match(els.get("soft-metrics").innerHTML, /余音结束/);
  assert.match(els.get("hard-metrics").innerHTML, /余音结束/);
  assert.equal(els.get("soft-seek-end").disabled, false);

  const verdict = els.get("verdict");
  assert.match(verdict.className, /ok/);
  assert.match(verdict.textContent, /判定压短/);
});

test("改一段敲击点立即撤下该段证据与总判定，另一段可回听", async () => {
  const { els } = boot();
  const soft = buildWav(makeTone({ durMs: 2600, tauMs: 420, amp0: 0.8, noise: 0.0008 }));
  const hard = buildWav(makeTone({ durMs: 2000, tauMs: 150, amp0: 0.8, noise: 0.0008 }));
  await loadFile(els, "soft", soft);
  await loadFile(els, "hard", hard);
  clickWave(els, "soft", 400 / 2600);
  clickWave(els, "hard", 400 / 2000);
  assert.match(els.get("verdict").textContent, /判定压短/);

  // 重新点软吊的敲击点：软吊证据撤下，总判定挂起；实挂结果仍在、按钮可用。
  clickWave(els, "soft", 500 / 2600);
  assert.match(els.get("soft-metrics").innerHTML, /未标记|敲击时刻/);
  assert.match(els.get("verdict").textContent, /软吊段证据未就绪/);
  assert.match(els.get("hard-metrics").innerHTML, /余音结束/);
  assert.equal(els.get("hard-seek-end").disabled, false);

  // 自动重算默认开：再点一次有效位置后立即恢复判定。
  clickWave(els, "soft", 400 / 2600);
  assert.match(els.get("verdict").textContent, /判定压短/);
});

test("手动模式：改标记不重算，点立即重算才出结果", async () => {
  const { els } = boot();
  const auto = els.get("auto-recompute");
  auto.checked = false;
  auto.dispatch("change");
  assert.equal(els.get("manual-hint").hidden, false);

  const soft = buildWav(makeTone({ durMs: 2600, tauMs: 420, amp0: 0.8, noise: 0.0008 }));
  const hard = buildWav(makeTone({ durMs: 2000, tauMs: 150, amp0: 0.8, noise: 0.0008 }));
  await loadFile(els, "soft", soft);
  await loadFile(els, "hard", hard);
  clickWave(els, "soft", 400 / 2600);
  clickWave(els, "hard", 400 / 2000);
  // 手动模式下只标不算：没有指标，判定挂起。
  assert.doesNotMatch(els.get("soft-metrics").innerHTML, /余音结束/);
  assert.match(els.get("verdict").textContent, /挂起/);

  els.get("recompute-all").dispatch("click");
  assert.match(els.get("soft-metrics").innerHTML, /余音结束/);
  assert.match(els.get("verdict").textContent, /判定压短/);
});

test("高底噪（弱敲击）段报错并要求重录，总判定证据不全", async () => {
  const { els } = boot();
  const soft = buildWav(makeTone({ durMs: 2600, tauMs: 420, amp0: 0.8, noise: 0.0008 }));
  const noisy = buildWav(makeTone({ durMs: 1600, tauMs: 200, amp0: 0.004, noise: 0.002 }));
  await loadFile(els, "soft", soft);
  await loadFile(els, "hard", noisy);
  clickWave(els, "soft", 400 / 2600);
  clickWave(els, "hard", 400 / 1600);

  const errBox = els.get("hard-error");
  assert.equal(errBox.hidden, false);
  assert.match(errBox.textContent, /三倍/);
  assert.match(els.get("verdict").textContent, /实挂段证据未就绪/);
  // 软吊仍可正常回听、跳听。
  assert.equal(els.get("soft-seek-end").disabled, false);
});

test("不合规 WAV（立体声/超长）在载入时被拒，不残留旧状态", async () => {
  const { els } = boot();
  // 先正常载入一段。
  const good = buildWav(makeTone({ durMs: 2000, tauMs: 150, amp0: 0.8, noise: 0.0008 }));
  await loadFile(els, "hard", good);
  clickWave(els, "hard", 400 / 2000);
  assert.match(els.get("hard-metrics").innerHTML, /余音结束/);

  // 再传一个超 30 秒的文件：报错且旧证据被清空。
  const tooLong = buildWav(new Float32Array(SR * 31));
  await loadFile(els, "hard", tooLong);
  assert.match(els.get("hard-error").textContent, /30 秒/);
  assert.match(els.get("hard-metrics").innerHTML, /尚未载入/);
});

test("跳听按钮把 audio.currentTime 设到敲击点/结束点", async () => {
  const { els } = boot();
  const hard = buildWav(makeTone({ durMs: 2000, tauMs: 150, amp0: 0.8, noise: 0.0008 }));
  await loadFile(els, "hard", hard);
  clickWave(els, "hard", 400 / 2000);
  const audio = els.get("hard-audio");
  els.get("hard-seek-marker").dispatch("click");
  assert.ok(Math.abs(audio.currentTime - 0.4) < 1e-6);
  els.get("hard-seek-end").dispatch("click");
  // 结束点是相对录音起点的绝对秒数（敲击 0.4s + 余音时长）。
  assert.ok(audio.currentTime > 0.4);
});

test("演示 WAV 脚本产物可直接走 UI 流程", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decay-ui-"));
  const script = path.join(ROOT, "scripts", "make_demo_wavs.py");
  if (!fs.existsSync(script)) { t.skip("缺演示脚本"); return; }
  execFileSync("python3", ["-I", script, dir], { stdio: "ignore" });
  const { els } = boot();
  await loadFile(els, "soft", fs.readFileSync(path.join(dir, "soft.wav")));
  await loadFile(els, "hard", fs.readFileSync(path.join(dir, "hard.wav")));
  clickWave(els, "soft", 400 / 2600);
  clickWave(els, "hard", 400 / 2000);
  assert.match(els.get("verdict").textContent, /判定压短/);
  fs.rmSync(dir, { recursive: true, force: true });
});
