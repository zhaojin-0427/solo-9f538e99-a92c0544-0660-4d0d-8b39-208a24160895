#!/usr/bin/env python3
"""生成余音对照演示用的 16 位单声道 PCM WAV（仅标准库）。

用法：python3 -I scripts/make_demo_wavs.py <输出目录>

四段录音，敲击点统一在 400 ms（击前留 400 ms 底噪，满足 200 ms 要求）：
  soft.wav            软吊，余音长（衰减时间常数 420 ms），完整结束
  hard.wav            实挂，余音短（时间常数 150 ms），完整结束
  hard_truncated.wav  试截尾：实挂还没等到五窗低声就掐断 → 只能给下界
  weak_strike.wav     底噪过高：敲击幅度与底噪同量级 → 衰减线不过 3 倍门限
"""

import math
import os
import struct
import sys
import wave

SR = 48000
STRIKE_MS = 400
FREQ = 880.0


def _rng(seed):
    state = seed

    def nxt():
        nonlocal state
        state = (state * 1103515245 + 12345) & 0x7FFFFFFF
        return state / 0x7FFFFFFF - 0.5

    return nxt


def render(duration_s, amp0, tau_s, noise_amp, seed):
    """指数衰减正弦 + 均匀分布底噪。"""
    n = int(round(duration_s * SR))
    strike = int(round(STRIKE_MS / 1000 * SR))
    rand = _rng(seed)
    out = []
    for i in range(n):
        t = i / SR
        s = rand() * 2 * noise_amp
        if i >= strike:
            dt = (i - strike) / SR
            s += amp0 * math.exp(-dt / tau_s) * math.sin(2 * math.pi * FREQ * t)
        out.append(max(-1.0, min(1.0, s)))
    return out


def write_wav(path, samples):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        frames = b"".join(struct.pack("<h", round(max(-1, min(1, x)) * 32767)) for x in samples)
        w.writeframes(frames)


def main(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    clips = {
        # 文件名: (总时长 s, 敲击幅度, 衰减时间常数 s, 底噪幅度, 随机种子)
        "soft.wav": (2.6, 0.8, 0.42, 0.0008, 11),
        "hard.wav": (2.0, 0.8, 0.15, 0.0008, 23),
        # 1.05 s 总长：击后 650 ms，慢衰减下凑不齐五个连续低窗。
        "hard_truncated.wav": (1.05, 0.8, 0.30, 0.0008, 37),
        # 敲级 0.004、底噪 0.002：击后 RMS/10 与底噪同量级，过不了 3 倍门限。
        "weak_strike.wav": (1.6, 0.004, 0.2, 0.002, 51),
    }
    for name, args in clips.items():
        write_wav(os.path.join(out_dir, name), render(*args))
        print("wrote", os.path.join(out_dir, name))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: python3 -I make_demo_wavs.py <output-dir>")
    main(sys.argv[1])
