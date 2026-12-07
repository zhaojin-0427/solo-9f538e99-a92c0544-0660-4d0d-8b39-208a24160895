/* 余音对照页交互：录音全程留在本页（object URL + 内存样本），不上传服务端。 */
(function () {
  "use strict";

  var Core = window.DecayCore;
  var sides = {};

  function $(id) { return document.getElementById(id); }
  function ms(v) { return (Math.round(v * 10) / 10).toFixed(1); }

  function Side(key) {
    this.key = key; // soft | hard
    this.label = key === "soft" ? "软吊" : "实挂";
    this.parsed = null;
    this.result = null;
    this.markerMs = null;
    this.objectUrl = null;
    this.audio = $(key + "-audio");
    this.canvasEl = $(key + "-canvas");
    this.ctx = this.canvasEl.getContext("2d");
    this.bind();
  }

  Side.prototype.bind = function () {
    var self = this;
    $(this.key + "-file").addEventListener("change", function (e) {
      self.loadFile(e.target.files && e.target.files[0]);
    });
    this.canvasEl.addEventListener("click", function (e) {
      if (!self.parsed) return;
      var rect = self.canvasEl.getBoundingClientRect();
      var ratio = (e.clientX - rect.left) / rect.width;
      self.setMarker(ratio * self.parsed.durationMs);
    });
    $(this.key + "-seek-marker").addEventListener("click", function () {
      if (self.markerMs != null) self.audio.currentTime = self.markerMs / 1000;
    });
    $(this.key + "-seek-end").addEventListener("click", function () {
      var r = self.result;
      if (!r || r.status !== "ok") return;
      var abs = r.confirmed ? r.endAbsMs : r.lowerBoundAbsMs;
      self.audio.currentTime = abs / 1000;
    });
  };

  Side.prototype.loadFile = function (file) {
    var self = this;
    if (!file) return;
    file.arrayBuffer().then(function (buf) {
      var parsed;
      try {
        parsed = Core.parseWav(buf);
      } catch (err) {
        self.reset();
        self.showError(err.message);
        return;
      }
      if (self.objectUrl) URL.revokeObjectURL(self.objectUrl);
      self.parsed = parsed;
      self.objectUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
      self.audio.src = self.objectUrl;
      self.markerMs = null;
      self.result = null;
      self.clearError();
      self.renderMetrics();
      self.drawWave();
      scheduleRecompute();
    }).catch(function (err) {
      self.reset();
      self.showError("读取文件失败：" + err);
    });
  };

  Side.prototype.reset = function () {
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    this.parsed = null;
    this.result = null;
    this.markerMs = null;
    this.audio.removeAttribute("src");
    this.audio.load();
    this.ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
    this.renderMetrics();
  };

  Side.prototype.setMarker = function (t) {
    if (!this.parsed) return;
    this.markerMs = Math.max(0, Math.min(this.parsed.durationMs, t));
    // 改敲击点：立即撤下本段证据与总判定；另一段不受影响、照常回听。
    this.result = null;
    this.clearError();
    this.drawWave();
    this.renderMetrics();
    if ($("auto-recompute").checked) {
      this.recompute();
    }
    // 无论是否自动重算，最后都按当前证据刷新总判定（手动模式下本段为未就绪）。
    renderVerdict();
  };

  Side.prototype.recompute = function () {
    if (!this.parsed) return;
    if (this.markerMs == null) {
      this.showError("请先在波形上点选敲击时刻");
      this.result = null;
      this.renderMetrics();
      return;
    }
    this.clearError();
    this.result = Core.analyzeRecording({
      samples: this.parsed.samples,
      sampleRate: this.parsed.sampleRate,
      strikeMs: this.markerMs,
    });
    if (this.result.status === "error") this.showError(this.result.message);
    this.drawWave();
    this.renderMetrics();
  };

  Side.prototype.clearError = function () { $(this.key + "-error").hidden = true; };
  Side.prototype.showError = function (msg) {
    var box = $(this.key + "-error");
    box.hidden = false;
    box.textContent = "需重录/重标：" + msg;
  };

  Side.prototype.renderMetrics = function () {
    var out = $(this.key + "-metrics");
    if (!this.parsed) {
      out.innerHTML = '<p class="hint">尚未载入录音。限 30 秒内的 16 位单声道 PCM WAV。</p>';
      this.setSeekEnabled(false);
      return;
    }
    var rows = [
      ["录音时长", ms(this.parsed.durationMs) + " ms"],
      ["采样率", this.parsed.sampleRate + " Hz"],
      ["敲击时刻", this.markerMs == null ? "未标记（点波形标定）" : ms(this.markerMs) + " ms"],
    ];
    var r = this.result;
    if (r && r.status === "ok") {
      rows.push(["底噪（击前 200 ms RMS）", r.noiseFloor.toExponential(3)]);
      rows.push(["击后首 40 ms RMS", r.attackRms.toExponential(3)]);
      rows.push(["衰减线（÷10）", r.decayLine.toExponential(3)]);
      if (r.confirmed) {
        rows.push(["余音结束（自敲击）", ms(r.endMs) + " ms（五窗低声已证实）"]);
      } else {
        rows.push(["余音时长下界", "≥ " + ms(r.lowerBoundMs) + " ms（片尾未证实）"]);
        rows.push(["末尾连续低窗", r.trailingLowWindows + " 个（不足 5 个）"]);
      }
      this.setSeekEnabled(true);
    } else {
      this.setSeekEnabled(false);
    }
    out.innerHTML = rows.map(function (p) {
      return '<div class="metric"><span>' + p[0] + '</span><b>' + p[1] + '</b></div>';
    }).join("");
  };

  Side.prototype.setSeekEnabled = function (on) {
    $(this.key + "-seek-marker").disabled = !on || this.markerMs == null;
    $(this.key + "-seek-end").disabled = !on || !(this.result && this.result.status === "ok");
  };

  Side.prototype.drawWave = function () {
    var canvas = this.canvasEl;
    var dpr = window.devicePixelRatio || 1;
    var cssW = canvas.clientWidth || 720;
    var cssH = 130;
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
    var ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!this.parsed) return;

    var s = this.parsed.samples;
    var buckets = cssW;
    var per = Math.max(1, Math.floor(s.length / buckets));
    ctx.strokeStyle = "#8a6f57";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (var x = 0; x < buckets; x++) {
      var min = 1, max = -1;
      for (var i = x * per; i < Math.min(s.length, (x + 1) * per); i++) {
        if (s[i] < min) min = s[i];
        if (s[i] > max) max = s[i];
      }
      var y1 = cssH / 2 - (max * cssH) / 2.2;
      var y2 = cssH / 2 - (min * cssH) / 2.2;
      ctx.moveTo(x + 0.5, y1);
      ctx.lineTo(x + 0.5, y2);
    }
    ctx.stroke();

    var dur = this.parsed.durationMs;
    var drawV = function (t, color, label) {
      var px = (t / dur) * cssW;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssH);
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = "11px sans-serif";
      ctx.fillText(label, Math.min(px + 3, cssW - 90), 12);
    };
    if (this.markerMs != null) drawV(this.markerMs, "#b23b2e", "敲击 " + ms(this.markerMs));
    var r = this.result;
    if (r && r.status === "ok") {
      if (r.confirmed) drawV(r.endAbsMs, "#2f6b3c", "结束 " + ms(r.endAbsMs));
      else drawV(r.lowerBoundAbsMs, "#345d8a", "下界 " + ms(r.lowerBoundAbsMs));
    }
  };

  function scheduleRecompute() {
    // 文件刚换、标记还没打；自动模式下等标记后自然触发，这里只刷总判定。
    renderVerdict();
  }

  function renderVerdict() {
    var box = $("verdict");
    var soft = sides.soft, hard = sides.hard;
    var threshold = parseFloat($("min-shorten").value);
    var softReady = soft.result && soft.result.status === "ok";
    var hardReady = hard.result && hard.result.status === "ok";

    if (soft.markerMs != null && !soft.result) softReady = false;
    if (hard.markerMs != null && !hard.result) hardReady = false;

    if (!softReady || !hardReady) {
      box.className = "banner warn";
      var waiting = [];
      if (!softReady) waiting.push("软吊");
      if (!hardReady) waiting.push("实挂");
      box.textContent = "总判定挂起：" + waiting.join("、") +
        "段证据未就绪（未载入、未标敲击点或需重录）。另一段可照常回听。";
      return;
    }
    if (!isFinite(threshold) || threshold < 0) {
      box.className = "banner error";
      box.textContent = "请先填有效的「实挂至少短多少 ms 才算压短」（≥0 的整数）。";
      return;
    }
    var v = Core.compareVerdict(soft.result, hard.result, threshold);
    var cls = v.verdict === "shortened" ? "ok"
      : v.verdict === "not-shortened" ? "ok" : v.verdict === "incomplete" ? "error" : "warn";
    box.className = "banner " + cls;
    var prefix = {
      shortened: "✅ ",
      "not-shortened": "➖ ",
      inconclusive: "⏸ ",
      incomplete: "⏸ ",
    }[v.verdict];
    box.textContent = prefix + v.message;
  }

  // 初始化
  ["soft", "hard"].forEach(function (k) { sides[k] = new Side(k); });
  $("recompute-all").addEventListener("click", function () {
    sides.soft.recompute();
    sides.hard.recompute();
    renderVerdict();
  });
  $("min-shorten").addEventListener("input", function () { renderVerdict(); });
  $("auto-recompute").addEventListener("change", function (e) {
    $("manual-hint").hidden = e.target.checked;
    if (e.target.checked) {
      sides.soft.recompute();
      sides.hard.recompute();
      renderVerdict();
    }
  });
  window.addEventListener("resize", function () {
    sides.soft.drawWave();
    sides.hard.drawWave();
  });
  renderVerdict();
})();
