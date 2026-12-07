/*!
 * 余音对照 · 纯分析核心（无 DOM 依赖）
 *
 * 同一份代码在浏览器（挂到 window.DecayCore）和 Node（module.exports）里用，
 * 方便用 node --test 直接测算法。
 *
 * 规则（师傅口述口径，逐条落地）：
 *  - 每段限 30 秒内的 16 位单声道 PCM WAV。
 *  - 击前 200 ms 的 RMS 为底噪；击后首 40 ms 的 RMS ÷ 10 为衰减线。
 *  - 缺这两段，或衰减线不高于底噪三倍，判该段无效、提示重录。
 *  - 从敲击起每 20 ms 一窗；五个连续「完整窗」RMS 均低于衰减线，
 *    才以首窗起点为余音结束（相对敲击的时长）。
 *  - 片尾未证实结束时只报时长下界：末尾不足五窗的连续低声只算到其起点；
 *    末窗仍高于线时，下界算到下一窗起点。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.DecayCore = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var PRE_MS = 200;          // 击前底噪段
  var ATTACK_MS = 40;        // 击后敲击段
  var WINDOW_MS = 20;        // 滑窗宽
  var WINDOW_COUNT = 5;      // 连续低窗数
  var MAX_CLIP_MS = 30000;   // 单段上限 30 秒
  var NOISE_MARGIN = 3;      // 衰减线须高于底噪的倍数
  var ATTACK_DIVISOR = 10;   // 衰减线 = 击后 RMS / 10

  function rms(samples, start, end) {
    if (!(end > start)) return 0;
    var acc = 0;
    for (var i = start; i < end; i++) {
      var v = samples[i];
      acc += v * v;
    }
    return Math.sqrt(acc / (end - start));
  }

  function isArrayBufferLike(b) {
    return b instanceof ArrayBuffer ||
      (b && Object.prototype.toString.call(b) === "[object ArrayBuffer]");
  }

  function asBytes(buffer) {
    // 鸭子类型优先：既能接 ArrayBuffer/TypeArray，也不被跨 realm 的 instanceof 差异坑到。
    if (buffer && typeof buffer.byteLength === "number") {
      if (buffer instanceof Uint8Array ||
          Object.prototype.toString.call(buffer) === "[object Uint8Array]") {
        return buffer;
      }
      if (isArrayBufferLike(buffer)) return new Uint8Array(buffer);
      if (buffer.buffer && isArrayBufferLike(buffer.buffer)) {
        return new Uint8Array(buffer.buffer, buffer.byteOffset || 0, buffer.byteLength);
      }
    }
    throw new Error("无法读取文件字节");
  }

  /**
   * 校验并解析 16 位单声道 PCM WAV。
   * 不合规直接抛 Error（中文消息，界面原样提示重录）。
   * 返回 { sampleRate, samples(Float32Array, -1..1), frames, durationMs }。
   */
  function parseWav(buffer) {
    var bytes = asBytes(buffer);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    function strAt(off, len) {
      var s = "";
      for (var i = 0; i < len; i++) s += String.fromCharCode(bytes[off + i]);
      return s;
    }

    if (bytes.byteLength < 44 || strAt(0, 4) !== "RIFF" || strAt(8, 4) !== "WAVE") {
      throw new Error("不是 WAV 文件（需 RIFF/WAVE 头），请重录为 16 位单声道 PCM WAV");
    }

    var fmt = null;
    var dataOff = 0;
    var dataLen = 0;
    var off = 12;
    while (off + 8 <= bytes.byteLength) {
      var id = strAt(off, 4);
      var size = view.getUint32(off + 4, true);
      var body = off + 8;
      if (size > bytes.byteLength || body + size > bytes.byteLength) {
        throw new Error("WAV 块损坏（长度超出文件），请重新导出录音");
      }
      if (id === "fmt ") {
        if (size < 16) throw new Error("fmt 块过短，不是标准 PCM WAV");
        fmt = {
          audioFormat: view.getUint16(body, true),
          channels: view.getUint16(body + 2, true),
          sampleRate: view.getUint32(body + 4, true),
          bitsPerSample: view.getUint16(body + 14, true),
        };
      } else if (id === "data") {
        dataOff = body;
        dataLen = size;
      }
      off = body + size + (size & 1); // 奇数块补一个 pad 字节
    }

    if (!fmt) throw new Error("WAV 缺 fmt 块，请重录为 PCM WAV");
    if (dataLen === 0) throw new Error("WAV 缺 data 块或没有采样数据，请重录");

    var problems = [];
    if (fmt.audioFormat !== 1) problems.push("非 PCM 格式（压缩格式不收）");
    if (fmt.channels !== 1) problems.push("需单声道，实为 " + fmt.channels + " 声道");
    if (fmt.bitsPerSample !== 16) {
      problems.push("需 16 位采样，实为 " + fmt.bitsPerSample + " 位");
    }
    if (!fmt.sampleRate || fmt.sampleRate <= 0) problems.push("采样率无效");
    if (problems.length) {
      throw new Error("录音格式不合规：" + problems.join("；") + "。请重录为 16 位单声道 PCM WAV");
    }

    var usable = Math.min(dataLen, bytes.byteLength - dataOff);
    var frameBytes = (fmt.bitsPerSample / 8) * fmt.channels;
    if (!(frameBytes >= 1) || usable < frameBytes) {
      throw new Error("data 块与采样参数对不上，请重录为 16 位单声道 PCM WAV");
    }
    var frames = Math.floor(usable / frameBytes);
    var samples = new Float32Array(frames);
    for (var i = 0; i < frames; i++) {
      samples[i] = view.getInt16(dataOff + i * 2, true) / 32768;
    }
    var durationMs = (frames / fmt.sampleRate) * 1000;
    if (durationMs > MAX_CLIP_MS + 1e-6) {
      throw new Error(
        "录音长 " + Math.round(durationMs / 1000) + " 秒，超过 30 秒上限，请截短后重传"
      );
    }
    return {
      sampleRate: fmt.sampleRate,
      samples: samples,
      frames: frames,
      durationMs: durationMs,
    };
  }

  function fail(errorCode, message, extra) {
    var out = { status: "error", errorCode: errorCode, message: message };
    if (extra) Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  /**
   * 分析一段已解析录音。
   * 入参：{ samples, sampleRate, strikeMs（敲击点，相对录音起点） }
   * 成功返回：
   *   { status:"ok", confirmed:true,  endMs, ... }
   *   { status:"ok", confirmed:false, lowerBoundMs, ... }
   * 失败返回（界面提示重录/重标）：
   *   { status:"error", errorCode:"missing-segments" | "weak-strike", message }
   */
  function analyzeRecording(input) {
    var samples = input.samples;
    var sr = input.sampleRate;
    var strikeMs = input.strikeMs;
    var n = samples.length;

    if (!isFinite(strikeMs) || strikeMs < 0) {
      return fail("bad-marker", "敲击时刻无效，请先在波形上标出敲击点");
    }

    var preN = Math.round((PRE_MS / 1000) * sr);
    var atkN = Math.round((ATTACK_MS / 1000) * sr);
    var winN = Math.max(1, Math.round((WINDOW_MS / 1000) * sr));
    var strike = Math.round((strikeMs / 1000) * sr);

    var missing = [];
    if (strike >= n) missing.push("敲击点落在录音之外");
    if (strike - preN < 0) missing.push("击前不足 200 ms，底噪段不完整");
    if (strike + atkN > n) missing.push("击后不足 40 ms，敲击段不完整");
    if (missing.length) {
      return fail("missing-segments", missing.join("；") + "，请重录或把敲击点标到有效位置");
    }

    var noiseFloor = rms(samples, strike - preN, strike);
    var attackRms = rms(samples, strike, strike + atkN);
    var decayLine = attackRms / ATTACK_DIVISOR;

    if (!(decayLine > NOISE_MARGIN * noiseFloor)) {
      return fail(
        "weak-strike",
        "衰减线（击后首 40 ms RMS ÷ 10 = " + amp(decayLine) +
          "）未高于底噪（" + amp(noiseFloor) + "）的三倍，敲击不明显或底噪过高，请重录",
        { noiseFloor: noiseFloor, attackRms: attackRms, decayLine: decayLine, strikeMs: strikeMs }
      );
    }

    // 只数「完整窗」：末端不足一窗的零头不参与。
    var completeWindows = Math.floor((n - strike) / winN);
    var windows = [];
    for (var k = 0; k < completeWindows; k++) {
      var s = strike + k * winN;
      var e = s + winN;
      var v = rms(samples, s, e);
      windows.push({
        index: k,
        startMs: (k * winN / sr) * 1000,
        rms: v,
        low: v < decayLine,
        complete: true,
      });
    }

    // 正向找第一组五个连续完整低窗。
    var endIndex = -1;
    for (var a = 0; a + WINDOW_COUNT <= completeWindows; a++) {
      var allLow = true;
      for (var b = 0; b < WINDOW_COUNT; b++) {
        if (!windows[a + b].low) { allLow = false; break; }
      }
      if (allLow) { endIndex = a; break; }
    }

    if (endIndex >= 0) {
      var endMs = (endIndex * winN / sr) * 1000;
      return {
        status: "ok",
        confirmed: true,
        strikeMs: strikeMs,
        endMs: endMs,                 // 相对敲击
        endAbsMs: strikeMs + endMs,   // 相对录音起点，供跳听
        noiseFloor: noiseFloor,
        attackRms: attackRms,
        decayLine: decayLine,
        windows: windows,
        completeWindows: completeWindows,
      };
    }

    // 未证实：从片尾往回数连续低窗，下界只算到这串低窗的起点。
    var lowRun = 0;
    while (lowRun < completeWindows && windows[completeWindows - 1 - lowRun].low) lowRun++;
    var boundIndex = completeWindows - lowRun; // 末窗不低时等于 completeWindows
    var lowerBoundMs = (boundIndex * winN / sr) * 1000;
    return {
      status: "ok",
      confirmed: false,
      strikeMs: strikeMs,
      lowerBoundMs: lowerBoundMs,
      lowerBoundAbsMs: strikeMs + lowerBoundMs,
      trailingLowWindows: lowRun,
      noiseFloor: noiseFloor,
      attackRms: attackRms,
      decayLine: decayLine,
      windows: windows,
      completeWindows: completeWindows,
    };
  }

  /** 线性幅度转显示用，避免一长串小数。 */
  function amp(v) {
    if (!isFinite(v)) return "—";
    if (v === 0) return "0";
    return v.toExponential(2);
  }

  function isOk(r) { return !!r && r.status === "ok"; }

  /**
   * 总判定。soft/hard 为 analyzeRecording 的结果（或 null）。
   * minShortenMs：师傅填的「实挂至少短多少毫秒才算压短」。
   * 返回 { verdict, message, diffMs, needRerecord }。
   * verdict: shortened | not-shortened | inconclusive | incomplete
   */
  function compareVerdict(soft, hard, minShortenMs) {
    var min = Number(minShortenMs);
    if (!isFinite(min) || min < 0) {
      throw new Error("压短阈值需为不小于 0 的毫秒数");
    }
    var need = [];
    if (!isOk(soft)) need.push("软吊");
    if (!isOk(hard)) need.push("实挂");
    if (need.length) {
      return {
        verdict: "incomplete",
        message: "证据不足：" + need.join("、") + "段没有有效分析结果，请补录或重算后再判定。",
        diffMs: null,
        needRerecord: need,
      };
    }

    // 1) 两段都证实结束：直接比时长。
    if (soft.confirmed && hard.confirmed) {
      var d = soft.endMs - hard.endMs;
      if (d >= min) {
        return {
          verdict: "shortened",
          message: "判定压短：软吊余音 " + fmt(soft.endMs) + " ms，实挂 " +
            fmt(hard.endMs) + " ms，实挂短 " + fmt(d) + " ms，达到阈值 " + fmt(min) + " ms。",
          diffMs: d,
          needRerecord: [],
        };
      }
      return {
        verdict: "not-shortened",
        message: "判定未压短：软吊余音 " + fmt(soft.endMs) + " ms，实挂 " +
          fmt(hard.endMs) + " ms，实挂仅短 " + fmt(d) + " ms，未达阈值 " + fmt(min) + " ms。",
        diffMs: d,
        needRerecord: [],
      };
    }

    // 2) 软吊只有下界、实挂已证实：下界差都够阈值才敢说压短。
    if (!soft.confirmed && hard.confirmed) {
      var guaranteed = soft.lowerBoundMs - hard.endMs;
      if (guaranteed >= min) {
        return {
          verdict: "shortened",
          message: "判定压短：软吊仅知 ≥ " + fmt(soft.lowerBoundMs) + " ms，实挂 " +
            fmt(hard.endMs) + " ms 已结束；即使按下界算实挂也至少短 " + fmt(guaranteed) +
            " ms，达到阈值 " + fmt(min) + " ms。",
          diffMs: guaranteed,
          needRerecord: [],
        };
      }
      return {
        verdict: "inconclusive",
        message: "证据不足：软吊只拿到下界 " + fmt(soft.lowerBoundMs) + " ms，实挂实测 " +
          fmt(hard.endMs) + " ms，无法确认相差 " + fmt(min) + " ms。请补录软吊" +
          "（片尾要录到余音结束后再留够五窗）。",
        diffMs: null,
        needRerecord: ["软吊"],
      };
    }

    // 3) 软吊证实、实挂只有下界：下界已不短于软吊 → 肯定没压短；否则补实挂。
    if (soft.confirmed && !hard.confirmed) {
      if (hard.lowerBoundMs >= soft.endMs) {
        return {
          verdict: "not-shortened",
          message: "判定未压短：实挂时长下界 " + fmt(hard.lowerBoundMs) + " ms 已不短于软吊实测 " +
            fmt(soft.endMs) + " ms，实挂不可能更短。",
          diffMs: null,
          needRerecord: [],
        };
      }
      return {
        verdict: "inconclusive",
        message: "证据不足：实挂只拿到下界 " + fmt(hard.lowerBoundMs) + " ms，软吊实测 " +
          fmt(soft.endMs) + " ms，压短与否都可能。请补录实挂（延长录音到五窗低声之后）。",
        diffMs: null,
        needRerecord: ["实挂"],
      };
    }

    // 4) 两段都只有下界：怎么比都不作结论。
    return {
      verdict: "inconclusive",
      message: "证据不足：两段片尾都没等到五窗低声，仅知软吊 ≥ " +
        fmt(soft.lowerBoundMs) + " ms、实挂 ≥ " + fmt(hard.lowerBoundMs) +
        " ms，无法判定；两段都需补录延长。",
      diffMs: null,
      needRerecord: ["软吊", "实挂"],
    };
  }

  function fmt(v) { return String(Math.round(v * 10) / 10); }

  return {
    PRE_MS: PRE_MS,
    ATTACK_MS: ATTACK_MS,
    WINDOW_MS: WINDOW_MS,
    WINDOW_COUNT: WINDOW_COUNT,
    MAX_CLIP_MS: MAX_CLIP_MS,
    NOISE_MARGIN: NOISE_MARGIN,
    rms: rms,
    parseWav: parseWav,
    analyzeRecording: analyzeRecording,
    compareVerdict: compareVerdict,
  };
});
