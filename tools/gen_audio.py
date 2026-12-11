# -*- coding: utf-8 -*-
"""
《烦什么蛇》音频素材生成器（纯 Python 标准库，无第三方依赖）
运行：python tools/gen_audio.py
输出：minigame/assets/audio/*.wav

赛博朋克风格：Am-F-C-G 循环，bass + arp + pad + kick + hat。
音效全部为合成音，避免引入外部版权素材。
"""
import wave
import math
import struct
import os
import random

SR = 22050  # 采样率，兼顾体积与音质
BASE = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', 'minigame', 'assets', 'audio'))
os.makedirs(BASE, exist_ok=True)
random.seed(20261210)


def write_wav(name, samples):
    path = os.path.join(BASE, name)
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        frames = bytearray()
        for s in samples:
            v = int(max(-1.0, min(1.0, s)) * 32767)
            frames += struct.pack('<h', v)
        w.writeframes(bytes(frames))
    print('%-12s %5.2fs  %7d bytes' % (name, len(samples) / float(SR), os.path.getsize(path)))


def wave_val(kind, phase):
    s = math.sin(phase)
    if kind == 'tri':
        return 2.0 / math.pi * math.asin(s)
    if kind == 'square':
        return 1.0 if s >= 0 else -1.0
    if kind == 'saw':
        return 2.0 * (phase / (2 * math.pi) % 1.0) - 1.0
    return s


def add_event(buf, start, length, freq, amp, kind='sine', decay=0.0,
              attack=0.005, release=0.02):
    """往缓冲区叠加一个带 ADSR 包络的音符"""
    i0 = int(start * SR)
    i1 = min(len(buf), int((start + length) * SR))
    if i1 <= i0 or freq <= 0:
        return
    step = 2 * math.pi * freq
    for i in range(i0, i1):
        t = (i - i0) / float(SR)
        env = 1.0
        if decay:
            env *= math.exp(-t / decay)
        if t < attack:
            env *= t / attack
        if t > length - release:
            env *= max(0.0, (length - t) / release)
        buf[i] += amp * env * wave_val(kind, step * t)


def kick(buf, start, amp=0.24):
    i0 = int(start * SR)
    i1 = min(len(buf), i0 + int(0.18 * SR))
    for i in range(i0, i1):
        t = (i - i0) / float(SR)
        f = 150.0 * math.exp(-t / 0.03) + 48.0
        buf[i] += amp * math.exp(-t / 0.06) * math.sin(2 * math.pi * f * t)


def hat(buf, start, amp=0.035):
    i0 = int(start * SR)
    i1 = min(len(buf), i0 + int(0.05 * SR))
    for i in range(i0, i1):
        t = (i - i0) / float(SR)
        buf[i] += amp * math.exp(-t / 0.012) * (random.random() * 2 - 1)


def normalize(buf, peak=0.8):
    m = max(abs(x) for x in buf) or 1.0
    k = peak / m
    return [x * k for x in buf]


def fade(buf, fin=0.002, fout=0.02):
    n = len(buf)
    ni = max(1, int(fin * SR))
    no = max(1, int(fout * SR))
    for i in range(min(ni, n)):
        buf[i] *= i / float(ni)
    for i in range(min(no, n)):
        buf[n - 1 - i] *= i / float(no)
    return buf


def make_bgm():
    """8 秒无缝循环：Am - F - C - G，每小节 2 秒，120 BPM"""
    buf = [0.0] * int(SR * 8.0)
    chords = [
        (110.00, (220.00, 261.63, 329.63)),  # Am
        (87.31, (174.61, 220.00, 261.63)),   # F
        (130.81, (261.63, 329.63, 392.00)),  # C
        (98.00, (196.00, 246.94, 293.66)),   # G
    ]
    bar, beat = 2.0, 0.5
    for b, (root, notes) in enumerate(chords):
        t0 = b * bar
        for k in range(4):                      # bass
            add_event(buf, t0 + k * beat, beat * 0.82, root, 0.15,
                      'tri', decay=0.18)
        arp = (notes[0], notes[1], notes[2], notes[1] * 2,
               notes[2], notes[1], notes[0] * 2, notes[2])
        for k in range(8):                      # arp
            add_event(buf, t0 + k * 0.25, 0.20, arp[k], 0.075,
                      'sine', decay=0.07)
        for f in notes:                         # pad
            add_event(buf, t0, bar * 0.96, f / 2.0, 0.028,
                      'sine', attack=0.15, release=0.25)
        for k in range(4):                      # kick
            kick(buf, t0 + k * beat)
        for k in range(8):                      # hihat
            hat(buf, t0 + k * 0.25 + 0.125)
    return fade(normalize(buf, 0.70), 0.02, 0.08)


def make_eat():
    """吃词：短促上行三音"""
    buf = [0.0] * int(SR * 0.28)
    for i, f in enumerate((523.25, 659.25, 783.99)):
        add_event(buf, i * 0.075, 0.16, f, 0.38, 'tri', decay=0.06)
    return fade(normalize(buf), fin=0.002, fout=0.02)


def make_combo():
    """连击：轻快上行"""
    buf = [0.0] * int(SR * 0.34)
    for i, f in enumerate((659.25, 783.99, 1046.50)):
        add_event(buf, i * 0.07, 0.20, f, 0.34, 'sine', decay=0.10)
    return fade(normalize(buf), fin=0.002, fout=0.02)


def make_over():
    """结束：下行四音"""
    buf = [0.0] * int(SR * 0.62)
    for i, f in enumerate((440.00, 349.23, 293.66, 220.00)):
        add_event(buf, i * 0.13, 0.26, f, 0.35, 'tri', decay=0.16)
    return fade(normalize(buf, 0.78), fin=0.002, fout=0.05)


def make_start():
    """开局：上行琶音"""
    buf = [0.0] * int(SR * 0.40)
    for i, f in enumerate((523.25, 659.25, 783.99, 1046.50)):
        add_event(buf, i * 0.075, 0.18, f, 0.32, 'tri', decay=0.09)
    return fade(normalize(buf, 0.75), fin=0.002, fout=0.03)


def make_turn():
    """转向：极短轻音"""
    buf = [0.0] * int(SR * 0.09)
    add_event(buf, 0, 0.075, 880.0, 0.24, 'sine', decay=0.025)
    return fade(normalize(buf, 0.5), fin=0.002, fout=0.01)


def make_click():
    """按钮：短促点击音"""
    buf = [0.0] * int(SR * 0.07)
    add_event(buf, 0, 0.055, 1320.0, 0.22, 'sine', decay=0.018)
    return fade(normalize(buf, 0.5), fin=0.002, fout=0.008)


if __name__ == '__main__':
    write_wav('bgm.wav', make_bgm())
    write_wav('eat.wav', make_eat())
    write_wav('combo.wav', make_combo())
    write_wav('over.wav', make_over())
    write_wav('start.wav', make_start())
    write_wav('turn.wav', make_turn())
    write_wav('click.wav', make_click())
    print('输出目录:', BASE)
