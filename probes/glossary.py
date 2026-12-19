"""Check /voice terms in a fresh Pi and during a run with a custom skill catalog. No network or audio."""
import json
import os
import signal
from pathlib import Path
import subprocess
import tempfile

signal.alarm(30)
root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as work:
    home = Path(work)
    agent = home / "agent"
    for name in ("visible", "hidden"):
        path = agent / "skills" / name / "SKILL.md"
        path.parent.mkdir(parents=True)
        path.write_text(f"""---
name: {name}
description: Example.
disable-model-invocation: {str(name == 'hidden').lower()}
---
## Glossary
- **{name}Keyword**: A test term.
""")
    helper = home / "catalog.ts"
    helper.write_text("""
export default function (pi) {
  pi.on("before_agent_start", event => {
    event.systemPromptOptions.sections.skills = "visible Example.";
  });
  let done;
  pi.registerCommand("finish", { handler: async () => done() });
  pi.on("agent_start", async (_, ctx) => {
    const gate = new Promise(resolve => { done = resolve; });
    ctx.ui.notify(ctx.getSystemPrompt().includes("visible Example.") ? "active" : "wrong catalog");
    await gate;
    ctx.abort();
  });
}
""")
    (agent / "settings.json").write_text(json.dumps({"retry": {"enabled": False}}))
    (agent / "models.json").write_text(json.dumps({"providers": {"local": {
        "baseUrl": "http://127.0.0.1:1", "api": "openai-completions", "apiKey": "unused",
        "models": [{"id": "test", "name": "test"}]}}}))
    env = dict(PATH=os.environ["PATH"], HOME=work, PI_CODING_AGENT_DIR=str(agent), PI_OFFLINE="1")
    with subprocess.Popen(["pi", "--mode", "rpc", "--no-session", "--no-extensions", "-e", str(root),
                           "-e", str(helper), "--model", "local/test"],
                          cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as p:
        def prompt(message, target):
            p.stdin.write(json.dumps({"type": "prompt", "message": message}) + "\n")
            p.stdin.flush()
            for line in p.stdout:
                event = json.loads(line)
                if event["type"] == target:
                    return event
                if event["type"] == "response" and not event["success"]:
                    raise RuntimeError(event["error"])
            raise RuntimeError("Pi exited")
        def check():
            event = prompt("/voice terms", "extension_ui_request")
            words = event["message"].split(", ")
            assert "visibleKeyword" in words and "hiddenKeyword" not in words
        try:
            check()
            print("Fresh session: OK", flush=True)
            active = prompt("Start", "extension_ui_request")
            try:
                assert active["message"] == "active"
                check()
                print("Custom catalog: OK")
            finally:
                prompt("/finish", "agent_settled")
            check()
            print("Idle again: OK")
        finally:
            p.stdin.close()
            p.wait(timeout=10)
