#!/usr/bin/env python3
"""Голосовой мост ИИ-стримера Аи.

Слушает /ws как ИИ-аватар (role=avatar, отдельный токен из /api/avatar/token),
получает реплики {type:'avatar', cmd:{type:'say', text, emotion}} и озвучивает
их локально: Piper TTS (ru_RU-irina-medium) -> WAV -> динамики.
В OBS голос ловится как «Захват звука приложения» (python.exe), а сама модель
показывается из Warudo через Spout. Текстовых пузырей и CSS-морды больше нет.

Запуск:
  python.exe tools/aya-voice.py            # постоянный мост
  python.exe tools/aya-voice.py --say TEXT # озвучить одну фразу и выйти
  python.exe tools/aya-voice.py --test     # проверить голос без сервера

Конфиг: %USERPROFILE%\\.workbuddy-ai\\aya\\voice.json (или AYA_VOICE_CONFIG).
"""
import io
import json
import os
import queue
import re
import ssl
import sys
import threading
import time
import wave
from pathlib import Path

DEFAULT_CFG = Path.home() / '.workbuddy-ai' / 'aya' / 'voice.json'
EMOJI = re.compile('[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]+')


def load_cfg():
    path = Path(os.environ.get('AYA_VOICE_CONFIG') or DEFAULT_CFG)
    if not path.exists():
        raise SystemExit('Нет конфига: ' + str(path))
    cfg = json.loads(path.read_text(encoding='utf-8-sig'))
    cfg['_log'] = str(path.with_name('voice.log'))
    return cfg


def log(cfg, msg):
    line = time.strftime('%H:%M:%S ') + str(msg)
    try:
        print(line, flush=True)
    except Exception:
        pass
    try:
        with open(cfg['_log'], 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except Exception:
        pass


def clean(text):
    t = EMOJI.sub(' ', str(text or ''))
    t = re.sub(r'https?://\S+', ' ', t)
    t = re.sub(r'[*_`#~>|]+', '', t)
    t = re.sub(r'\s+', ' ', t).strip()
    return t[:400]


def make_voice(cfg):
    from piper_tts import PiperVoice, SynthesisConfig
    model = cfg.get('model') or str(Path.home() / '.workbuddy-ai' / 'models' / 'piper' / 'ru_RU-irina-medium.onnx')
    voice = PiperVoice.load(model)
    syn = SynthesisConfig(
        length_scale=float(cfg.get('lengthScale', 0.9)),
        noise_scale=float(cfg.get('noiseScale', 0.667)),
        noise_w_scale=float(cfg.get('noiseW', 0.8)),
        volume=float(cfg.get('volume', 1.0)),
    )
    return voice, syn


def synth_wav(voice, syn, text):
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as wf:
        voice.synthesize_wav(text, wf, syn_config=syn)
    return buf.getvalue()


def pitch_wav(wav_bytes, pitch):
    """Поднимает тон и ускоряет речь (аниме-тембр): та же волна, но частота выше."""
    if abs(pitch - 1.0) < 0.01:
        return wav_bytes
    with wave.open(io.BytesIO(wav_bytes), 'rb') as r:
        params = r.getparams()
        frames = r.readframes(r.getnframes())
    out = io.BytesIO()
    with wave.open(out, 'wb') as w:
        w.setnchannels(params.nchannels)
        w.setsampwidth(params.sampwidth)
        w.setframerate(max(8000, int(params.framerate * pitch)))
        w.writeframes(frames)
    return out.getvalue()


def find_cable_device(name):
    """Ищет устройство вывода VB-Audio Virtual Cable (CABLE Input / VB-Audio Point)."""
    try:
        import sounddevice as sd
    except Exception:
        return None, 0
    want = [s.strip().lower() for s in str(name or 'VB-Audio Point').split('|') if s.strip()]
    cands = []
    for i, d in enumerate(sd.query_devices()):
        if d.get('max_output_channels', 0) <= 0:
            continue
        n = str(d.get('name', '')).lower()
        if not any(w in n for w in want):
            continue
        try:
            api = sd.query_hostapis(d['hostapi'])['name']
        except Exception:
            api = ''
        # WDM-KS у VB-Cable работает только в callback-режиме — его и берём первым.
        rank = 0 if 'WDM-KS' in api else 1
        cands.append((rank, i, d['max_output_channels']))
    if not cands:
        return None, 0
    cands.sort()
    _, idx, ch = cands[0]
    return idx, min(16, ch) if ch >= 2 else ch


def play_cable(cfg, wav_bytes):
    """Играет голос в VB-Cable: его слышит Warudo (lip sync) и OBS (захват CABLE Input)."""
    import numpy as np
    import sounddevice as sd
    idx, ch = find_cable_device(cfg.get('outputDevice', 'VB-Audio Point'))
    if idx is None:
        return False
    with wave.open(io.BytesIO(wav_bytes), 'rb') as r:
        sr = r.getframerate()
        nch = r.getnchannels()
        raw = r.readframes(r.getnframes())
    pcm = np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0
    if nch > 1:
        pcm = pcm.reshape(-1, nch).mean(axis=1)
    if len(pcm) < 8:
        return True
    pitch = float(cfg.get('pitch', 1.16))
    rate = int(cfg.get('outputRate', 48000))
    n_out = max(1, int(len(pcm) / sr / pitch * rate))
    pos = np.linspace(0, len(pcm) - 1, n_out, dtype=np.float64) * (sr * pitch / rate)
    pos = np.clip(pos, 0, len(pcm) - 1)
    mono = np.interp(pos, np.arange(len(pcm)), pcm).astype(np.float32)
    fade = min(256, len(mono) // 8)
    if fade > 0:
        mono[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)
        mono[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
    tail = int(rate * 0.12)
    mono = np.concatenate([mono, np.zeros(tail, dtype=np.float32)])
    data = np.repeat(mono[:, None], ch, axis=1)
    cursor = [0]
    done = threading.Event()

    def cb(outdata, frames, time_info, status):
        i = cursor[0]
        chunk = data[i:i + frames]
        if len(chunk) < frames:
            outdata[:len(chunk)] = chunk
            outdata[len(chunk):] = 0
            cursor[0] = i + len(chunk)
            done.set()
        else:
            outdata[:] = chunk
            cursor[0] = i + frames

    stream = sd.OutputStream(device=idx, channels=ch, samplerate=rate, dtype='float32',
                             callback=cb, blocksize=1024)
    with stream:
        done.wait(timeout=len(mono) / rate + 4.0)
    return True


def play_wav(cfg, wav_bytes):
    pitch = float(cfg.get('pitch', 1.16))
    if cfg.get('useCable', True):
        try:
            if play_cable(cfg, wav_bytes):
                return
        except Exception as e:
            log(cfg, 'CABLE не сработал (%r), играю в обычные динамики' % (e,))
    import winsound
    wav_bytes = pitch_wav(wav_bytes, pitch)
    try:
        winsound.PlaySound(wav_bytes, winsound.SND_MEMORY)
        return
    except Exception as e:
        log(cfg, 'SND_MEMORY не сработал (%r), играю через файл' % (e,))
    tmp = Path(os.environ.get('TEMP') or '.') / ('aya_voice_%d.wav' % os.getpid())
    tmp.write_bytes(wav_bytes)
    winsound.PlaySound(str(tmp), winsound.SND_FILENAME)


def say_once(cfg, voice, syn, text):
    text = clean(text)
    if not text:
        return
    t0 = time.time()
    wav = synth_wav(voice, syn, text)
    t1 = time.time()
    play_wav(cfg, wav)
    t2 = time.time()
    log(cfg, 'say %d симв.: синтез %.2fс, голос %.2fс | %s' % (len(text), t1 - t0, t2 - t1, text[:90]))


def worker(cfg, voice, syn, q):
    while True:
        text = q.get()
        if text is None:
            return
        try:
            say_once(cfg, voice, syn, text)
        except Exception as e:
            log(cfg, 'ошибка озвучки: %r' % (e,))


def minimize_console():
    # Свёрнутое окно консоли остаётся в списке «Захвата звука приложения» OBS,
    # но не мешает на экране.
    try:
        import ctypes
        hwnd = ctypes.windll.kernel32.GetConsoleWindow()
        if hwnd:
            ctypes.windll.user32.ShowWindow(hwnd, 6)
    except Exception:
        pass


def run(cfg):
    import websocket
    if cfg.get('minimize', True):
        minimize_console()
    url = cfg.get('url') or 'wss://77-221-143-59.nip.io/ws'
    token = cfg.get('token') or ''
    if not token:
        raise SystemExit('В конфиге нет token (POST /api/avatar/token)')
    log(cfg, 'загружаю голос…')
    voice, syn = make_voice(cfg)
    q = queue.Queue()
    threading.Thread(target=worker, args=(cfg, voice, syn, q), daemon=True).start()
    log(cfg, 'голос готов, подключаюсь к ' + url)
    last_text, last_at = '', 0.0
    sslopt = {'cert_reqs': ssl.CERT_NONE} if cfg.get('insecure') else None
    while True:
        ws = None
        try:
            ws = websocket.create_connection(url, timeout=35, sslopt=sslopt)
            ws.send(json.dumps({'type': 'hello', 'role': 'avatar', 'token': token}))
            log(cfg, 'на связи, жду реплик')
            while True:
                try:
                    raw = ws.recv()
                except websocket.WebSocketTimeoutException:
                    try:
                        ws.send(json.dumps({'type': 'ping', 'at': int(time.time() * 1000)}))
                    except Exception:
                        break
                    continue
                if not raw:
                    break
                try:
                    m = json.loads(raw)
                except Exception:
                    continue
                if m.get('type') != 'avatar':
                    continue
                cmd = m.get('cmd') or {}
                if cmd.get('type') != 'say':
                    continue
                text = clean(cmd.get('text'))
                if not text:
                    continue
                now = time.time()
                if text == last_text and now - last_at < 1.5:
                    continue
                last_text, last_at = text, now
                log(cfg, 'реплика: ' + text[:100])
                q.put(text)
        except KeyboardInterrupt:
            raise
        except Exception as e:
            log(cfg, 'связь потеряна: %r, переподключаюсь' % (e,))
        finally:
            try:
                if ws is not None:
                    ws.close()
            except Exception:
                pass
        time.sleep(2)


def main():
    cfg = load_cfg()
    args = sys.argv[1:]
    if args and args[0] == '--say':
        voice, syn = make_voice(cfg)
        say_once(cfg, voice, syn, ' '.join(args[1:]))
        return
    if args and args[0] == '--test':
        voice, syn = make_voice(cfg)
        say_once(cfg, voice, syn, 'Привет, Лиса! Это Ая. Я теперь говорю голосом и живу в Warudo.')
        return
    run(cfg)


if __name__ == '__main__':
    main()
