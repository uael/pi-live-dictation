/**
 * The words of a session that a speech model would not guess, such as the names of projects, tools and people, for its
 * glossary. Nothing to maintain: they come from the system prompt, with its glossaries, and from the conversation.
 */

import { existsSync, readFileSync } from "node:fs";

const DICTIONARY = "/usr/share/dict/words";
let dictionary: Set<string> | undefined;

/** Whether English has the word, as it is or as a simple form of another. */
function isEnglish(word: string): boolean {
	dictionary ??= new Set(existsSync(DICTIONARY) ? readFileSync(DICTIONARY, "utf8").toLowerCase().split("\n") : []);
	if (!dictionary.size) return true; // with no dictionary, only the form of a word tells a name
	const stems = [word];
	for (const [end, put] of [["s", ""], ["es", ""], ["ies", "y"], ["ed", ""], ["ed", "e"], ["ing", ""], ["ing", "e"], ["er", ""], ["er", "e"], ["est", ""], ["est", "e"], ["ier", "y"], ["iest", "y"], ["ly", ""]])
		if (word.endsWith(end)) stems.push(word.slice(0, -end.length) + put);
	const doubled = word.match(/^(.*(.))\2(?:ed|ing|er|est)$/);
	if (doubled) stems.push(doubled[1]);
	return stems.some((stem) => dictionary!.has(stem));
}

export interface Said {
	/** Whether the user said it: their French is not English, so only the form of a word counts there. */
	user: boolean;
	text: string;
}

/** The terms, the most useful first: those that a glossary defines, then the most frequent ones. */
export function terms(system: string, said: Said[], limit: number): string[] {
	const score = new Map<string, number>();
	const add = (term: string, by: number) => score.set(term, (score.get(term) ?? 0) + by);
	for (const text of [system, ...said.map((one) => one.text)])
		for (const [, term] of text.matchAll(/\*\*([^*\n<>{}[\]\\]{2,40})\*\*(?: \((?:spoken|private)[^)]*\))?:/g))
			if (term.split(" ").length <= 4) add(term, 1000);
	const read = (text: string, user: boolean, by: number) => {
		// Paths, links and long blocks of code hold names that nobody says.
		// What a glossary gives as spoken is how a term is misheard.
		const prose = text
			.replace(/```[\s\S]*?```|\(spoken:[^)]*\)|&\w+;|\b\w+['’]t\b/g, " ")
			.replace(/(?:https?:\/\/|[~.]?\/)\S+/g, " ");
		for (const match of prose.matchAll(/(?<![\p{L}\p{N}_$@./-])[\p{L}][\p{L}\p{N}_.-]*[\p{L}\p{N}]/gu)) {
			const word = match[0];
			if (word.length > 40 || (word.match(/\d/g)?.length ?? 0) > 4 || /[._-]{2}/.test(word)) continue;
			const before = prose.slice(Math.max(0, match.index - 2), match.index);
			const named = /\p{Ll}[\p{Lu}]/u.test(word) || (/^\p{Lu}{2,8}$/u.test(word) && (word.length < 4 || !isEnglish(word.toLowerCase()))) || (/^\p{Lu}/u.test(word) && /[\p{Ll},] $/u.test(before));
			const coined = !user && /^[a-z]+(?:-[a-z]+)*$/.test(word) && !word.split("-").every(isEnglish);
			if (named || coined) add(word, by);
		}
	};
	read(system, false, 1);
	for (const one of said) read(one.text, one.user, 3);
	return [...score].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([term]) => term);
}

/**
 * The text with each term that a glossary says is misheard, such as `**term** (spoken: turm)`, in its right spelling.
 * Only a form that is one word, no English word and no name that the text also uses is safe to replace: another can be
 * what the user meant.
 */
export function respell(text: string, glossaries: string): string {
	const used = glossaries.replace(/\(spoken:[^)]*\)/g, "").toLowerCase();
	for (const [, term, forms] of glossaries.matchAll(/\*\*([^*\n]+)\*\* \(spoken: ([^)]*)\)/g))
		for (const form of forms.split(",").map((one) => one.trim()))
			if (/^\p{L}{4,}$/u.test(form) && !/\s/.test(term) && !isEnglish(form.toLowerCase()) && !used.includes(form.toLowerCase()))
				text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${form}(?![\\p{L}\\p{N}_-])`, "giu"), () => term);
	return text;
}
