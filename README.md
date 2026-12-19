# pi-live-dictation

Dictation for [Pi](https://pi.dev): hold the space bar, speak, and read your words in the prompt as you say them.

- **Live, then exact.** A fast speech model writes a draft about twice a second while you speak. When you release the key, the most exact model writes the final text in its place.
- **It knows your words.** Each request carries up to 300 terms of the session as a glossary: names, tools and jargon from the system prompt, from the glossaries of your skills and from the conversation.
- **In English.** Speak French or English: a fast language model writes the draft and the final text in English, and keeps commands, paths, names and glossary terms as you said them. `/voice` turns it off.
- **Any model, one key.** Both models are any of [OpenRouter's speech models](https://openrouter.ai/models?output_modalities=transcription), so a better one is one command away.

## Install

```sh
pi install git:github.com/uael/pi-live-dictation
```

Then run `/login openrouter` in Pi. It needs a terminal that reports the release of a key (the [Kitty keyboard protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/)), such as Kitty or Ghostty. In a terminal that does not, the space bar only types spaces. The key must also repeat at least every 130 ms, as it does by default on macOS: this rhythm tells a held bar from spaces that a program sends.

## Use

| Key or command | What it does |
| --- | --- |
| Hold space | Listen until you release it. A tap still types a space. |
| Esc, while you hold | Drop the dictation. |
| `/voice` | Choose the model of the final text and that of the live text, or no live text, and whether the text is written in English or as spoken. |
| `/voice terms` | Show the glossary. |
| `/voice retry` | Send the last recording again. |

In an empty prompt the draft stands in the prompt itself, else just above it. The choice of models is kept in `~/.pi/agent/voice.json`.

## Your glossary

A skill or an instruction file can define a term and how it is misheard:

```md
## Glossary
- **kubectl** (spoken: cubectl): the command line of Kubernetes.
```

The speech model then gets `kubectl`, and a `cubectl` that still comes out is corrected. Only a form that is one word, no English word and used nowhere else in your instructions is corrected.

## What leaves your machine

OpenRouter and the provider of each model receive your speech, the glossary and the end of the conversation, and the language model receives the text and the glossary. Requests ask for providers that do not collect data.

## Cost

With the default models, `elevenlabs/scribe-v2` for the final text and `microsoft/mai-transcribe-2.5` for the live text, an hour of speech costs about $1.15: $0.87 for the live text and $0.28 for the final one. Writing in English adds a request to `google/gemini-3.5-flash-lite` for each draft and for the final text: with a glossary of 300 terms, one costs about $0.0004 and takes about 1.3 s.

## Check

`npm run check` checks the types. `python3 probes/glossary.py` checks `/voice terms` before, during and after a run with a custom skill catalog. `uvx --with pyte python probes/keys.py` runs each key situation in the real Pi with a fake microphone and a fake OpenRouter.
