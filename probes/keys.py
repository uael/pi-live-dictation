"""The keys of a dictation in the real Pi, off screen, with a fake microphone and a fake OpenRouter: no sound, no cost.

    uvx --with pyte python probes/keys.py
    uvx --with pyte python probes/keys.py speech.wav    # this speech (16 kHz mono) to the real OpenRouter
"""

import base64
import fcntl
import http.server
import json
import os
import pty
import select
import shutil
import signal
import struct
import sys
import tempfile
import termios
import threading
import time

import pyte

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SPEECH = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else ""
MICROPHONE = """
import { appendFileSync, readFileSync } from "node:fs";
export const SPEECH = { sampleRate: 16000, channels: "mono", framesPerChunk: 480 };
export const permissionStatus = () => "granted";
const log = (line) => appendFileSync(process.env.FAKE_LOG, line + "\\n");
const file = process.env.FAKE_SPEECH && readFileSync(process.env.FAKE_SPEECH);
const start = file && file.indexOf("data") + 8;
const sound = (i) => file ? (start + 2 * i + 1 < file.length ? file.readInt16LE(start + 2 * i) / 32768 : 0)
  : i % 48000 > 38400 ? 0 : 0.2 * Math.sin(i / 5);
export class Recorder {
  static async open(options) { log("open"); await new Promise((f) => setTimeout(f, 150)); return Object.assign(new Recorder(), { options, n: 0 }); }
  start() { this.timer = setInterval(() => { const at = this.n++ * 1600; this.options.onChunk({ samples: Float32Array.from({ length: 1600 }, (_, i) => sound(at + i)) }); }, 100); }
  async stop() { clearInterval(this.timer); return { samples: Float32Array.from({ length: this.n * 1600 }, (_, i) => sound(i)), complete: true }; }
  async close() { clearInterval(this.timer); log("close"); }
}
"""
requests, translations, broken = [], [], set()


class Api(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if self.path.endswith("/chat/completions"):
            said = body["messages"][-1]["content"]
            translations.append((body["model"], said))
            status, answer = (503, {"error": {"message": "busy"}}) if "chat" in broken else (200, {"choices": [{"message": {"content": said + " (en)"}}]})
            return self.reply(status, answer)
        seconds = (len(base64.b64decode(body["input_audio"]["data"])) - 44) / 32000
        final = body["model"].startswith("elevenlabs/")
        requests.append((final, round(seconds, 1)))
        time.sleep(0.3)
        words = " ".join(f"{'Word' if final else 'word'}{i}" for i in range(round(seconds * 2)))
        self.reply(*((503, {"error": {"message": "overloaded"}}) if final in broken else (200, {"text": words})))

    def reply(self, status, answer):
        answer = json.dumps(answer).encode()
        try:
            self.send_response(status)
            self.send_header("content-length", str(len(answer)))
            self.end_headers()
            self.wfile.write(answer)
        except BrokenPipeError:
            pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Api)
threading.Thread(target=server.serve_forever, daemon=True).start()
folder = tempfile.mkdtemp()
copy, log = f"{folder}/extension", f"{folder}/log"
shutil.copytree(HERE, copy, symlinks=True, ignore=shutil.ignore_patterns("@earendil-works", ".git"))
with open(f"{copy}/node_modules/@handy-computer/recorder/index.js", "w") as f:
    f.write(MICROPHONE)
open(log, "w").close()
pid, fd = pty.fork()
if pid == 0:
    env = {k: os.environ[k] for k in ("HOME", "USER", "PATH")} | {"TERM": "xterm-256color", "FAKE_LOG": log}
    env |= {"FAKE_SPEECH": SPEECH} if SPEECH else {"PI_VOICE_API": f"http://127.0.0.1:{server.server_port}", "OPENROUTER_API_KEY": "fake"}
    os.execvpe("pi", ["pi", "--no-session", "--no-extensions", "-e", copy], env)
screen = pyte.Screen(110, 50)
stream = pyte.ByteStream(screen)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 110, 0, 0))
os.kill(pid, signal.SIGWINCH)


def run(seconds):
    end = time.time() + seconds
    while time.time() < end:
        if select.select([fd], [], [], 0.01)[0]:
            data = os.read(fd, 65536)
            stream.feed(data)
            if b"\x1b[?u" in data:
                os.write(fd, b"\x1b[?7u")  # this terminal tells the release of a key


def parts():
    """What stands just above the prompt, and the prompt."""
    rows = [row.rstrip() for row in screen.display]
    rules = [i for i, row in enumerate(rows) if row.startswith("───")]
    above = " / ".join(row.strip() for row in rows[max(0, rules[-2] - 4) : rules[-2]] if row.strip())
    return above, "\n".join(rows[rules[-2] + 1 : rules[-1]]).strip()


def press(seconds):
    os.write(fd, b" ")
    run(0.225)
    end = time.time() + seconds
    while time.time() < end:
        os.write(fd, b" ")
        run(0.03)


def send(*texts, gap=0.3):
    """Text from a program, such as `rex send`: in one piece, and no release of a key."""
    for text in texts:
        os.write(fd, text.encode())
        run(gap)


def opened():
    """How often the microphone opened, and how often it closed."""
    with open(log) as f:
        lines = f.read().split()
    return lines.count("open"), lines.count("close")


def release():
    os.write(fd, b"\x1b[32;1:3u")


def clear():
    os.write(fd, b"\x15" * 40)
    run(0.4)


def check(name, good):
    print("ok  " if good else "FAIL", name, "" if good else parts())


run(8)
if SPEECH:
    began, shown = time.time(), ""
    length = (os.path.getsize(SPEECH) - 44) / 32000
    os.write(fd, b" ")
    run(0.225)
    while time.time() - began < length + 0.6:
        os.write(fd, b" ")
        run(0.03)
        if parts()[1] != shown:
            shown = parts()[1]
            print(f"{time.time() - began:5.1f}s  {' '.join(shown.split())[-150:]}")
    release()
    began = time.time()
    while "Writing" in parts()[0] or time.time() - began < 0.3:
        run(0.05)
    print(f"final, {time.time() - began:.1f}s after the release:\n{parts()[1]}")
else:
    press(3)
    check("the words stand in the prompt while the key is held", "word3" in parts()[1] and "Listening" in parts()[0])
    release()
    run(1)
    check("the final text takes the place of the draft", parts()[1].startswith("Word0 Word1") and "word" not in parts()[1])
    check("the draft and the final text are written in English", parts()[1].endswith("(en)") and any(said.startswith("word0") for _, said in translations) and all(model == "google/gemini-3.5-flash-lite" for model, _ in translations))
    clear()
    press(14)
    release()
    live = [seconds for final, seconds in requests if not final]
    check(f"a long dictation sends short parts: at most {max(live)} s", max(live) < 12)
    run(1)
    clear()
    for char in "fix the bug":
        os.write(fd, char.encode())
        run(0.03)
        os.write(fd, b"\x1b[%d;1:3u" % ord(char))
        run(0.03)
    check("a tap of the space bar types a space", parts()[1] == "fix the bug")
    clear()
    count = opened()[0]
    send("a bc d  e", " f g", " ", " ", "h  ", "  i")
    run(1.7)
    check("sent text keeps each space", parts()[1] == "a bc d  e f g  h    i" and "Listening" not in parts()[0])
    check("and opens no microphone", opened()[0] == count)
    clear()
    send("x", " ", " ", " ", " ", "y", gap=0.18)
    check("so does each slow space", parts()[1] == "x    y" and opened()[0] == count)
    clear()
    send("/voice nothing here", " ", gap=0.1)
    check("so does a sent command", parts()[1] == "/voice nothing here")
    clear()
    send(" ", " ", " ", "x")
    check("so do spaces sent to an empty prompt", "Listening" not in parts()[0] and "   x" in "\n".join(screen.display))
    clear()
    send(" ")
    run(2)
    check("a sent space leaves no microphone open", len(set(opened())) == 1)
    clear()
    for char in "fix the bug":
        os.write(fd, char.encode())
        run(0.03)
        os.write(fd, b"\x1b[%d;1:3u" % ord(char))
        run(0.03)
    press(2)
    check("after typed text, the draft stands above the prompt", "word1" in parts()[0] and parts()[1] == "fix the bug")
    release()
    run(1)
    check("the final text follows the typed text", parts()[1].startswith("fix the bug Word0"))
    clear()
    press(2)
    os.write(fd, b"\x1b")
    run(0.2)
    count = len(requests)
    press(0.5)
    release()
    run(0.6)
    check("escape drops the draft and sends nothing more", parts()[1] == "" and len(requests) == count)
    press(2)
    os.write(fd, b"\x1b[32;1:3u\x15")
    run(1)
    check("a draft that the user removed does not come back", parts()[1] == "")
    clear()
    os.write(fd, b" ")
    run(0.3)
    os.write(fd, b" " * 9)  # a busy Pi gets the repeats of a while in one piece
    run(0.03)
    press(2)
    check("a busy Pi still sees the key held", parts()[1].startswith("word0") and "Listening" in parts()[0])
    release()
    run(1)
    clear()
    os.write(fd, b" ")
    run(0.4)
    for _ in range(30):
        os.write(fd, b"\x1b[32;1:2u")  # some terminals say which key is a repeat
        run(0.05)
    check("a repeat that the terminal names starts a dictation", parts()[1].startswith("word0"))
    release()
    run(1)
    clear()
    broken.add(True)
    press(2)
    release()
    run(1)
    check("when the final model fails, the draft stays", parts()[1].startswith("word0") and "overloaded" in "\n".join(screen.display))
    broken.clear()
    clear()
    os.write(fd, b"/voice retry\r")
    run(1.2)
    check("/voice retry writes the final text", parts()[1].startswith("Word0"))
    clear()
    broken.add(False)
    press(2)
    release()
    run(1)
    check("when the live model fails, the final text still comes", parts()[1].startswith("Word0"))
    broken.clear()
    clear()
    broken.add("chat")
    press(2)
    release()
    run(1)
    check("when the translation fails, the text comes as spoken", parts()[1].startswith("Word0") and "(en)" not in parts()[1] and "written as spoken" in "\n".join(screen.display))
    broken.clear()
    clear()
    press(1)
    run(2.5)
    check("a lost release ends the dictation", parts()[1].startswith("Word0") and "Listening" not in parts()[0])
    events = open(log).read().split()
    check("each microphone that opened is closed", events.count("open") == events.count("close"))
os.kill(pid, signal.SIGKILL)
os.close(fd)
shutil.rmtree(folder)
