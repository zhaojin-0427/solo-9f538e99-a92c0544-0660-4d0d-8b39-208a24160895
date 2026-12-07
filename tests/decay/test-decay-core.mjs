import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(new URL("..", import.meta.url).pathname, "..");
const Core = require(path.join(ROOT, "app", "static", "js", "decay-core.js"));

const SR = 48000;

// 合成 PCM 字节并按完整 WAV 容器封装（小端，16-bit mono）。
function buildWav(samples, sampleRate = SR, { bits = 16, channels = 1, pcm = true } = {}) {
  const bytesPerSample = bits / 8;
  const dataLen = samples.length * bytesPerSample * channels;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(pcm ? 1 : 3, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataLen, 40);
  let off = 44;
  for (const s of samples) {
    const x = Math.max(-1, Math.min(1, s));
    if (bits === 8) {
      buf.writeUInt8(Math.round((x + 1) * 127.5), off);
      off += 1;
    } else {
      buf.writeInt16LE(Math.round(x * 32767), off);
      off += 2;
    }
  }
  return buf;
}

function parse(buf) {
  return Core.parseWav(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

// 造一段：[0,strike) 底噪；strike 起指数衰减正弦；可选尾长。
function makeTone({
  sr = SR,
  strikeMs = 300,
  durMs = 1500,
  amp0 = 0.8,
  decayMs = 150,
  noise = 0.002,
  freq = 880,
  seed = 1,
  trailingMs = 0,
}) {
  const n = Math.round((durMs / 1000) * sr);
  const strike = Math.round((strikeMs / 1000) * sr);
  const out = new Float32Array(n);
  let rng = seed;
  const rnd = () => {
    rng = (rng * 1103515245 + 12345) & 0x7fffffff;
    return rng / 0x7fffffff - 0.5;
  };
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    out[i] = rnd() * 2 * noise;
    if (i >= strike) {
      const dt = (i - strike) / sr;
      const env = amp0 * Math.exp(-dt / (decayMs / 1000));
      // trailingMs 之后彻底静音（仍保留底噪），制造五窗低声。
      if (trailingMs === 0 || dt * 1000 < trailingMs) {
        out[i] += env * Math.sin(2 * Math.PI * freq * t);
      }
    }
  }
  return out;
}

test("parseWav 接受合规 16 位单声道 WAV", () => {
  const w = parse(buildWav(makeTone({})));
  assert.equal(w.sampleRate, SR);
  assert.equal(w.frames, Math.round(1.5 * SR));
  assert.ok(w.durationMs <= 1501 && w.durationMs >= 1499);
});

test("parseWav 拒绝立体声/8 位/非 PCM/超长", () => {
  assert.throws(() => parse(buildWav(makeTone({}), SR, { channels: 2 })), /单声道/);
  assert.throws(() => parse(buildWav(makeTone({}), SR, { bits: 8 })), /16 位/);
  assert.throws(() => parse(buildWav(makeTone({}), SR, { pcm: false })), /PCM/);
  const long = new Float32Array(SR * 31);
  assert.throws(() => parse(buildWav(long)), /30 秒/);
});

test("缺击前 200ms 或缺击后 40ms 报 missing-segments", () => {
  const samples = makeTone({ strikeMs: 100 }); // 击前不足 200ms
  const w = parse(buildWav(samples));
  let r = Core.analyzeRecording({ samples: w.samples, sampleRate: SR, strikeMs: 100 });
  assert.equal(r.status, "error");
  assert.equal(r.errorCode, "missing-segments");
  assert.match(r.message, /击前不足 200 ms/);

  const short = makeTone({ strikeMs: 300, durMs: 320 }); // 击后只有 20ms
  const w2 = parse(buildWav(short));
  r = Core.analyzeRecording({ samples: w2.samples, sampleRate: SR, strikeMs: 300 });
  assert.equal(r.errorCode, "missing-segments");
  assert.match(r.message, /击后不足 40 ms/);
});

test("衰减线未超底噪三倍报 weak-strike（底噪过高/敲击太弱）", () => {
  // 信号幅度压到与底噪同量级。
  const samples = makeTone({ amp0: 0.004, noise: 0.002, decayMs: 200, durMs: 1200 });
  const w = parse(buildWav(samples));
  const r = Core.analyzeRecording({ samples: w.samples, sampleRate: SR, strikeMs: 300 });
  assert.equal(r.status, "error");
  assert.equal(r.errorCode, "weak-strike");
  assert.match(r.message, /三倍/);
  assert.ok(r.decayLine <= 3 * r.noiseFloor + 1e-12);
});

test("五窗连续低声才定结束，结束点取首窗起点", () => {
  // 衰减时间常数 120ms，留足尾静音；结束应在约 250~350ms 量级。
  const samples = makeTone({ decayMs: 120, durMs: 2000, trailingMs: 600, noise: 0.0005 });
  const w = parse(buildWav(samples));
  const r = Core.analyzeRecording({ samples: w.samples, sampleRate: SR, strikeMs: 300 });
  assert.equal(r.status, "ok");
  assert.equal(r.confirmed, true);
  assert.equal(r.endMs % Core.WINDOW_MS, 0); // 落在 20ms 网格
  const endIdx = r.endMs / Core.WINDOW_MS;
  // 首窗及其后四窗都低于线。
  for (let k = endIdx; k < endIdx + 5; k++) assert.equal(r.windows[k].low, true);
  // 结束点之前不存在任何五连低。
  for (let a = 0; a + 5 <= endIdx; a++) {
    assert.ok(r.windows.slice(a, a + 5).some((x) => !x.low));
  }
  assert.ok(r.endMs > 100 && r.endMs < 700);
});

test("片尾未证实：下界算到末尾连续低窗的起点", () => {
  // 衰减时间常数 600ms；总时长卡在「已出现 3 个低窗、但凑不齐五个」的窗口。
  const samples = makeTone({ decayMs: 600, durMs: 1760, noise: 0.0004, amp0: 0.9 });
  const w = parse(buildWav(samples));
  const r = Core.analyzeRecording({ samples: w.samples, sampleRate: SR, strikeMs: 300 });
  assert.equal(r.status, "ok");
  assert.equal(r.confirmed, false);
  assert.equal(r.trailingLowWindows, 3);
  const boundIdx = r.lowerBoundMs / Core.WINDOW_MS;
  assert.equal(boundIdx, r.completeWindows - r.trailingLowWindows);
  // 下界之后的窗全低，零头短窗不计入。
  for (let k = boundIdx; k < r.completeWindows; k++) assert.equal(r.windows[k].low, true);
});

test("末窗仍高于线时，下界取最后完整窗之后（下一窗起点）", () => {
  const samples = makeTone({ decayMs: 2000, durMs: 800, noise: 0.0004, amp0: 0.9 });
  const w = parse(buildWav(samples));
  const r = Core.analyzeRecording({ samples: w.samples, sampleRate: SR, strikeMs: 300 });
  assert.equal(r.confirmed, false);
  assert.equal(r.trailingLowWindows, 0);
  assert.equal(r.lowerBoundMs, r.completeWindows * Core.WINDOW_MS);
});

test("末端不足一窗的零头不参与判定", () => {
  // 时长取非 20ms 整数倍。
  const samples = makeTone({ decayMs: 100, durMs: 1337, trailingMs: 500, noise: 0.0005 });
  const w = parse(buildWav(samples));
  const r = Core.analyzeRecording({ samples: w.samples, sampleRate: SR, strikeMs: 300 });
  assert.equal(r.status, "ok");
  const covered = r.strikeMs + r.completeWindows * Core.WINDOW_MS;
  assert.ok(covered <= w.durationMs);
  assert.ok(w.durationMs - covered < Core.WINDOW_MS);
});

test("compareVerdict 判定矩阵全覆盖", () => {
  const ok = (ms) => ({ status: "ok", confirmed: true, endMs: ms });
  const lb = (ms) => ({ status: "ok", confirmed: false, lowerBoundMs: ms });
  const err = Core.analyzeRecording({ samples: new Float32Array(10), sampleRate: SR, strikeMs: 5 });

  // 证据不全
  let v = Core.compareVerdict(err, ok(500), 50);
  assert.equal(v.verdict, "incomplete");
  assert.deepEqual(v.needRerecord, ["软吊"]);

  // 都证实，差达阈值 → 压短
  v = Core.compareVerdict(ok(800), ok(700), 50);
  assert.equal(v.verdict, "shortened");
  assert.equal(v.diffMs, 100);

  // 都证实，差不够 → 未压短
  v = Core.compareVerdict(ok(720), ok(700), 50);
  assert.equal(v.verdict, "not-shortened");

  // 软吊下界，实挂证实：下界差够 → 压短
  v = Core.compareVerdict(lb(800), ok(700), 50);
  assert.equal(v.verdict, "shortened");
  // 下界差不够 → 证据不足，补软吊
  v = Core.compareVerdict(lb(720), ok(700), 50);
  assert.equal(v.verdict, "inconclusive");
  assert.deepEqual(v.needRerecord, ["软吊"]);

  // 软吊证实，实挂下界：下界已不短 → 未压短
  v = Core.compareVerdict(ok(700), lb(800), 50);
  assert.equal(v.verdict, "not-shortened");
  // 下界更短 → 证据不足，补实挂
  v = Core.compareVerdict(ok(800), lb(700), 50);
  assert.equal(v.verdict, "inconclusive");
  assert.deepEqual(v.needRerecord, ["实挂"]);

  // 两段都下界 → 都补录
  v = Core.compareVerdict(lb(900), lb(700), 50);
  assert.equal(v.verdict, "inconclusive");
  assert.deepEqual(v.needRerecord, ["软吊", "实挂"]);

  assert.throws(() => Core.compareVerdict(ok(800), ok(700), -1), /阈值/);
});

test("端到端：用 scripts 生成的演示 WAV 实测四类情形", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decay-demo-"));
  const script = path.join(ROOT, "scripts", "make_demo_wavs.py");
  if (!fs.existsSync(script)) {
    t.skip("scripts/make_demo_wavs.py 不存在");
    return;
  }
  execFileSync("python3", ["-I", script, dir], { stdio: "ignore" });
  const read = (name) => Core.parseWav(fs.readFileSync(path.join(dir, name)));

  const soft = read("soft.wav");
  const hard = read("hard.wav");
  const rs = Core.analyzeRecording({ samples: soft.samples, sampleRate: soft.sampleRate, strikeMs: 400 });
  const rh = Core.analyzeRecording({ samples: hard.samples, sampleRate: hard.sampleRate, strikeMs: 400 });
  assert.equal(rs.confirmed, true);
  assert.equal(rh.confirmed, true);
  assert.ok(rs.endMs > rh.endMs, `软吊 ${rs.endMs} 应长于实挂 ${rh.endMs}`);
  const v = Core.compareVerdict(rs, rh, 50);
  assert.equal(v.verdict, "shortened");

  const cut = read("hard_truncated.wav");
  const rc = Core.analyzeRecording({ samples: cut.samples, sampleRate: cut.sampleRate, strikeMs: 400 });
  assert.equal(rc.confirmed, false);
  assert.ok(rc.lowerBoundMs > 0);

  const noisy = read("weak_strike.wav");
  const rn = Core.analyzeRecording({ samples: noisy.samples, sampleRate: noisy.sampleRate, strikeMs: 400 });
  assert.equal(rn.status, "error");
  assert.equal(rn.errorCode, "weak-strike");

  fs.rmSync(dir, { recursive: true, force: true });
});
