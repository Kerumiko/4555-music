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
        length_scale=float(cfg.get('lengthScale', 0.95)),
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


def play_wav(cfg, wav_bytes):
    import winsound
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
