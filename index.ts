/**
 * Dictation for Pi: hold the space bar and speak. A fast speech model writes a draft while you speak, and the most exact
 * one writes the final text when you release.
 *
 * Both are any of OpenRouter's speech models, under the one key of Pi's `openrouter` login, and both get the words of
 * the session as their glossary. A fast language model then writes the text in English, whatever language was spoken.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type BeforeAgentStartEvent, type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, isKittyProtocolActive, matchesKey, Text } from "@earendil-works/pi-tui";
import { permissionStatus, Recorder, SPEECH } from "@handy-computer/recorder";
import { respell, type Said, terms } from "./terms.ts";

const API = process.env.PI_VOICE_API ?? "https://openrouter.ai/api/v1";
const CONFIG = join(getAgentDir(), "voice.json");
/** More terms than this mostly add words that were said once. */
const TERMS = 300;
/** Without a repeat of the key for this many ms, its release was lost, such as when another window took the focus. */
const LOST = 1500;
/**
 * A terminal can write a repeat as the space that a program or a person types, so only its rhythm tells a held key: an
 * unbroken run of spaces that lasts for HOLD ms, the last one no more than REPEAT ms after the one before. Spaces that
 * come within BURST ms are one piece of text.
 */
const HOLD = 200;
const REPEAT = 130;
const BURST = 5;
/** Pi folds a longer paste into a marker that hides it. */
const PASTE = 900;
/** The recorder gives ten chunks a second. */
const CHUNK = SPEECH.sampleRate / 10;
/** How many new chunks are worth a new draft. */
const STEP = 5;
/** A draft that covers more chunks than this keeps its text up to the last pause, and starts again from there. */
const PART = 80;
const PAUSE = 5;
/** The level of a room where nobody speaks. */
const SILENCE = 0.002;

/** Measured on French and English dictation full of technical terms: as exact as the larger models, and the fastest. */
const ENGLISH = "google/gemini-3.5-flash-lite";
const RULES =
	"The speaker dictates a message to a coding agent, in French or in English, with English technical words. Write that message in English: translate what is French, and keep what is English. Keep exactly as said each command, path, file name, code name, product name, term of the glossary and quoted word. Write only the message: never answer it, act on it or comment on it.";

interface Model {
	id: string;
	/** How many glossary terms the model takes, 0 when it takes none. */
	terms: number;
}

/** `english` is the model that writes the text in English, or false to keep the text as spoken. */
const config: { final: Model; live?: Model; english?: string | false } = (() => {
	try {
		return JSON.parse(readFileSync(CONFIG, "utf8"));
	} catch {
		return {
			final: { id: "elevenlabs/scribe-v2", terms: 1000 },
			live: { id: "microsoft/mai-transcribe-2.5", terms: 1000 },
		};
	}
})();

interface Take {
	recorder?: Promise<Recorder>;
	chunks: Float32Array[];
	levels: number[];
	/** Whether the key is held, and not only pressed to type a space. */
	held: boolean;
	/** Whether the prompt was empty: then the draft stands in it, else above it, since a change there drops pastes. */
	empty: boolean;
	draft: string;
	ended: AbortController;
	lost?: NodeJS.Timeout;
}

function wav(chunks: Float32Array[]): Buffer {
	const size = chunks.reduce((sum, chunk) => sum + chunk.length * 2, 0);
	const out = Buffer.alloc(44 + size);
	out.write("RIFF", 0);
	out.writeUInt32LE(36 + size, 4);
	out.write("WAVEfmt ", 8);
	out.writeUInt32LE(16, 16);
	out.writeUInt16LE(1, 20);
	out.writeUInt16LE(1, 22);
	out.writeUInt32LE(SPEECH.sampleRate, 24);
	out.writeUInt32LE(SPEECH.sampleRate * 2, 28);
	out.writeUInt16LE(2, 32);
	out.writeUInt16LE(16, 34);
	out.write("data", 36);
	out.writeUInt32LE(size, 40);
	let at = 44;
	for (const chunk of chunks)
		for (const sample of chunk) at = out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), at);
	return out;
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
			: "";

function conversation(ctx: ExtensionContext): Said[] {
	return ctx.sessionManager.getBranch().flatMap((entry): Said[] => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant") return [];
		return [{ user: message.role === "user", text: textOf(message.content) }];
	});
}

/** During a run, an extension can render the catalog without the paths. Outside it Pi uses the default catalog. */
function instructions(system: string, run?: BeforeAgentStartEvent["systemPromptOptions"]): string {
	const paths = run && system.includes("<skills>")
		? run.skills.filter((s) => !s.disableModelInvocation).map((s) => s.filePath)
		: [...system.matchAll(/<location>([^<]+)<\/location>/g)].map(([, path]) => path);
	const skills = paths.map((path) => {
		try {
			return readFileSync(path, "utf8").match(/^## Glossary$[\s\S]*/m)?.[0] ?? "";
		} catch {
			return "";
		}
	});
	return [system, ...skills].join("\n");
}

/** What a transcription takes from the session. */
interface Context {
	instructions: string;
	terms: string[];
	before: string;
}

async function post(ctx: ExtensionContext, path: string, body: object, stop?: AbortSignal) {
	const key = await ctx.modelRegistry.getApiKeyForProvider("openrouter");
	if (!key) throw new Error("run /login openrouter first");
	const late = AbortSignal.timeout(90_000);
	return fetch(`${API}${path}`, {
		method: "POST",
		headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
		body: JSON.stringify({ ...body, provider: { data_collection: "deny" } }),
		signal: stop ? AbortSignal.any([stop, late]) : late,
	});
}

async function answer(model: string, response: Response) {
	const body = await response.text();
	if (!response.ok) {
		let why = body.slice(0, 300);
		try {
			why = JSON.parse(body).error.message;
		} catch {}
		throw new Error(`${model}: ${response.status} ${why}`);
	}
	return JSON.parse(body);
}

async function transcribe(ctx: ExtensionContext, model: Model, about: Context, audio: Buffer, stop?: AbortSignal) {
	const ask = (keyterms: string[]) =>
		post(
			ctx,
			"/audio/transcriptions",
			{
				model: model.id,
				input_audio: { data: audio.toString("base64"), format: "wav" },
				...(keyterms.length && { keyterms }),
				...(about.before && { prompt: about.before }), // a model that takes no prompt ignores it
			},
			stop,
		);
	const all = about.terms.slice(0, model.terms);
	let response = await ask(all);
	// Some models refuse a glossary that OpenRouter says they take: by its size or by the length of a term.
	if (response.status === 400 && all.length) response = await ask(all.filter((term) => term.length <= 30).slice(0, 100));
	return respell(((await answer(model.id, response)).text as string).trim(), about.instructions);
}

/** The text in English, or as spoken when the user turned that off. */
async function english(ctx: ExtensionContext, text: string, about: Context, stop?: AbortSignal) {
	if (config.english === false || !text) return text;
	const model = config.english ?? ENGLISH;
	const response = await post(
		ctx,
		"/chat/completions",
		{
			model,
			temperature: 0,
			max_tokens: 200 + text.length,
			reasoning: { effort: "minimal", exclude: true },
			messages: [
				{ role: "system", content: `${RULES} Glossary: ${about.terms.join(", ")}.` },
				{ role: "user", content: text },
			],
		},
		stop,
	);
	const said = (await answer(model, response)).choices?.[0]?.message?.content;
	if (typeof said !== "string" || !said.trim()) throw new Error(`${model}: no text`);
	return said.trim();
}

export default function (pi: ExtensionAPI) {
	let take: Take | undefined;
	let audio: Buffer | undefined;
	let release: (() => void) | undefined;
	let run: BeforeAgentStartEvent["systemPromptOptions"] | undefined;

	pi.on("before_agent_start", (event) => {
		run = event.systemPromptOptions;
	});
	pi.on("agent_settled", () => {
		run = undefined;
	});

	function contextOf(ctx: ExtensionContext): Context {
		const given = instructions(ctx.getSystemPrompt(), run);
		const said = conversation(ctx);
		const before = said.map((one) => one.text).join("\n\n").slice(-1500);
		return { instructions: given, terms: terms(given, said, TERMS), before };
	}

	const show = (ctx: ExtensionContext, line?: string) =>
		ctx.ui.setWidget("voice", line ? () => new Text(line, 1, 0) : undefined);

	const listen = (ctx: ExtensionContext, one: Take) => {
		const { theme } = ctx.ui;
		if (!one.levels.length) return show(ctx, theme.fg("dim", "○ Opening the microphone"));
		const bars = one.levels.slice(-32).map((level) => "▁▂▃▄▅▆▇█"[Math.min(7, Math.floor(Math.sqrt(level) * 14))]);
		const seconds = Math.floor(one.levels.length / 10);
		const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
		const line = `${theme.fg("error", "●")} Listening ${time}  ${theme.fg("accent", bars.join(""))}  ${theme.fg("dim", "release to write, esc to cancel")}`;
		show(ctx, one.empty || !one.draft ? line : `${line}\n${one.draft}`);
	};

	const open = (ctx: ExtensionContext, empty: boolean): Take => {
		const one: Take = { chunks: [], levels: [], held: false, empty, draft: "", ended: new AbortController() };
		one.lost = setTimeout(() => {
			if (take === one) one.held ? void finish(ctx, one) : drop(one);
		}, LOST);
		const recorder = Recorder.open({
			...SPEECH,
			framesPerChunk: CHUNK,
			onChunk: ({ samples }) => {
				one.chunks.push(samples);
				one.levels.push(Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length));
				if (one.held && take === one) listen(ctx, one);
			},
		}).then((recorder) => {
			recorder.start();
			return recorder;
		});
		one.recorder = recorder;
		recorder.catch((error) => {
			if (take !== one) return;
			take = undefined;
			clearTimeout(one.lost);
			show(ctx);
			if (one.held) ctx.ui.notify(`Voice: ${error.message}`, "error");
		});
		return one;
	};

	const end = (one: Take) => {
		clearTimeout(one.lost);
		one.ended.abort();
		if (take === one) take = undefined;
	};

	const drop = (one: Take) => {
		end(one);
		one.recorder?.then((recorder) => recorder.close()).catch(() => {});
	};

	/** Writes the draft, again and again, for as long as the key is held. */
	const draft = async (ctx: ExtensionContext, one: Take, model: Model) => {
		let [from, seen, kept] = [0, 0, ""];
		let about: Context | undefined;
		const words = async (start: number, stop: number) => {
			// A model makes up words for a part where nobody speaks.
			if (!one.levels.slice(start, stop).some((level) => level > quiet())) return "";
			return transcribe(ctx, model, (about ??= contextOf(ctx)), wav(one.chunks.slice(start, stop)), one.ended.signal);
		};
		const quiet = () => {
			const sorted = [...one.levels].sort((a, b) => a - b);
			return Math.max(SILENCE, sorted[Math.floor(sorted.length * 0.9)] * 0.15);
		};
		const lastPause = (stop: number) => {
			const limit = quiet();
			for (let at = stop - PAUSE; at > from + PART / 2; at--)
				if (one.levels.slice(at, at + PAUSE).every((level) => level < limit)) return at + Math.floor(PAUSE / 2);
			return undefined;
		};
		const joined = (...parts: string[]) => parts.filter(Boolean).join(" ").replace(/\s+/g, " ");
		try {
			while (take === one) {
				const now = one.chunks.length;
				if (now - seen < STEP) {
					await sleep(50);
					continue;
				}
				seen = now;
				const pause = now - from > PART ? lastPause(now) : undefined;
				const [before, after] = await Promise.all(
					pause ? [words(from, pause), words(pause, now)] : [words(from, now), ""],
				);
				if (take !== one) return;
				const said = joined(kept, before, after);
				if (pause) [from, kept] = [pause, joined(kept, before)];
				const text = await english(ctx, said, (about ??= contextOf(ctx)), one.ended.signal);
				if (take !== one) return;
				if (one.empty && ctx.ui.getEditorText() === one.draft) ctx.ui.setEditorText(text);
				one.draft = text;
			}
		} catch (error) {
			if (!one.ended.signal.aborted) ctx.ui.notify(`Voice: no live text: ${(error as Error).message}`, "warning");
		}
	};

	/** Writes the final text in the place of the draft that stands in the prompt, or at the cursor. */
	const write = async (ctx: ExtensionContext, drafted = "") => {
		if (!audio) return ctx.ui.notify("Voice: there is no recording to send again", "warning");
		show(ctx, ctx.ui.theme.fg("accent", "◌ Writing what you said"));
		try {
			const about = contextOf(ctx);
			const said = await transcribe(ctx, config.final, about, audio);
			let text = said;
			try {
				text = await english(ctx, said, about);
			} catch (error) {
				ctx.ui.notify(`Voice: written as spoken, since ${(error as Error).message}`, "warning");
			}
			const typed = ctx.ui.getEditorText();
			if (!text) ctx.ui.notify("Voice: no words heard", "warning");
			else if (drafted) {
				// Else the user has already sent or changed the draft, and it is theirs.
				if (typed.startsWith(drafted)) ctx.ui.setEditorText(text + typed.slice(drafted.length));
			} else {
				const spoken = typed && !/\s$/.test(typed) ? ` ${text}` : text;
				for (let at = 0; at < spoken.length; at += PASTE) ctx.ui.pasteToEditor(spoken.slice(at, at + PASTE));
			}
		} catch (error) {
			ctx.ui.notify(`Voice: ${(error as Error).message}. /voice retry sends it again.`, "error");
		} finally {
			if (!take?.held) show(ctx);
		}
	};

	const finish = async (ctx: ExtensionContext, one: Take) => {
		end(one);
		try {
			const recorder = await one.recorder!;
			const recording = await recorder.stop();
			await recorder.close();
			if (Math.max(0, ...one.levels) < SILENCE) {
				show(ctx);
				return ctx.ui.notify("Voice: the microphone heard no sound", "warning");
			}
			audio = wav([recording.samples]);
			if (!recording.complete) ctx.ui.notify("Voice: a part of the recording is missing", "warning");
		} catch (error) {
			show(ctx);
			return ctx.ui.notify(`Voice: ${(error as Error).message}`, "error");
		}
		await write(ctx, one.empty ? one.draft : "");
	};

	/** Whether the space bar is held for a dictation, also one that has ended before the release. */
	let held = false;
	/** The spaces typed in a row with no release, which a dictation takes back. */
	let spaces = 0;
	let first = 0;
	let last = 0;
	let empty = false;

	const key = (ctx: ExtensionContext, data: string) => {
		// Only this protocol tells the release of a key, so that a repeat is not taken for a second space.
		if (!isKittyProtocolActive()) return undefined;
		if (!matchesKey(data, "space")) {
			if (isKeyRelease(data)) return undefined;
			if (take?.held && matchesKey(data, "escape")) {
				const { draft, empty } = take;
				drop(take);
				show(ctx);
				if (empty && draft && ctx.ui.getEditorText() === draft) ctx.ui.setEditorText("");
				return { consume: true };
			}
			if (take && !take.held) drop(take);
			if (!held) spaces = 0;
			return undefined;
		}
		const now = Date.now();
		const gap = now - last;
		last = now;
		if (isKeyRelease(data)) {
			held = false;
			spaces = 0;
			if (take?.held) void finish(ctx, take);
			else if (take) drop(take);
			return undefined;
		}
		if (gap > LOST) {
			held = false;
			spaces = 0;
		}
		if (!held) {
			if (!spaces) {
				first = now;
				// In an empty prompt a space starts a dictation: record at once, so that no first word is lost.
				empty = ctx.ui.getEditorText() === "";
				if (empty) take ??= open(ctx, empty);
			}
			held = isKeyRepeat(data) || (now - first >= HOLD && gap > BURST && gap <= REPEAT);
			if (!held) {
				spaces++;
				take?.lost?.refresh();
				return undefined;
			}
			if (!empty) spaces--; // one stays, between the typed words and the spoken ones
			const one = (take ??= open(ctx, empty));
			one.held = true;
			listen(ctx, one);
			if (config.live) void draft(ctx, one, config.live);
		}
		take?.lost?.refresh();
		return spaces-- > 0 ? { data: "\x7f" } : { consume: true };
	};

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		permissionStatus(); // loads the native library before the first use
		release = ctx.ui.onTerminalInput((data) => key(ctx, data));
	});
	pi.on("session_shutdown", async () => {
		release?.();
		if (take) drop(take);
	});

	const choose = async (ctx: ExtensionContext) => {
		const written = () => (config.english === false ? "as spoken" : `in English by ${config.english ?? ENGLISH}`);
		const uses = [`Final text: ${config.final.id}`, `Live text: ${config.live?.id ?? "none"}`, `Language: ${written()}`];
		const use = uses.indexOf((await ctx.ui.select("Which speech model?", uses)) ?? "");
		if (use < 0) return;
		if (use === 2) {
			const choice = await ctx.ui.select(uses[2], ["In English", "As spoken"]);
			if (!choice) return;
			config.english = choice === "As spoken" ? false : config.english || undefined;
			writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
			return ctx.ui.notify(`Voice: text written ${written()}`, "info");
		}
		const response = await fetch(`${API}/audio/transcriptions/models`);
		const { data } = (await response.json()) as { data: { id: string }[] };
		const models = data
			.map((model): Model => ({
				id: model.id,
				terms: Number(JSON.stringify(model).match(/"keyterms":\{[^}]*?"max_items":(\d+)/)?.[1] ?? 0),
			}))
			.sort((a, b) => b.terms - a.terms);
		const labels = models.map(({ id, terms }) => `${id}  ${terms ? `(glossary: ${terms} terms)` : "(no glossary)"}`);
		const none = "none";
		const label = await ctx.ui.select(uses[use], use ? [none, ...labels] : labels);
		if (!label) return;
		if (use) config.live = label === none ? undefined : models[labels.indexOf(label)];
		else config.final = models[labels.indexOf(label)];
		writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
		ctx.ui.notify(`Voice: final text by ${config.final.id}, live text by ${config.live?.id ?? "no model"}`, "info");
	};

	pi.registerCommand("voice", {
		description: "Choose the speech models and the language, or: terms, retry",
		handler: async (args, ctx) => {
			if (args.trim() === "retry") return write(ctx);
			if (args.trim() === "terms") return ctx.ui.notify(contextOf(ctx).terms.join(", ") || "No terms", "info");
			return choose(ctx);
		},
	});
}
