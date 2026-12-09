/**
 * btw.ts — a single `/btw` side-question command, modeled after OpenCode's /btw.
 *
 * Design goals (and what this deliberately does NOT do):
 * - ONE command: `/btw <question>`. No aliases, no variants, no sub-sessions.
 * - The answer uses the current conversation's context and the current model.
 * - No tools are involved: the model just answers from a transcript. It cannot
 *   read files, run commands, or take any action.
 * - The answer is shown in an overlay dialog and is never appended to the
 *   session, so it does not affect later prompts.
 *
 * Dialog keys:
 *   Enter / Esc / Ctrl+C   close (aborts the request if still streaming)
 *   c                      copy the full answer to the clipboard
 *   Up / Down              scroll one line
 *   PageUp / PageDown      scroll a page
 */

import { copyToClipboard, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Markdown, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";

// --- transcript limits (side questions should stay cheap on context) ---
const MAX_TOOL_RESULT_CHARS = 600;
const MAX_TOOL_ARGS_CHARS = 200;
const MAX_TRANSCRIPT_CHARS = 24_000;
const HEAD_KEEP_CHARS = 3_000;

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const SYSTEM_PROMPT = `You are answering a one-off side question about an ongoing conversation between a user and a coding agent.

Rules:
- Answer from the transcript below plus your own knowledge. Be direct and concise.
- You have no tools. Never claim to run commands, read files, or take actions. If the transcript does not contain what is needed to answer, say so plainly.
- Your answer is shown to the user in a side dialog. It is NOT added to the conversation.
- Prefer short paragraphs or a brief list. No preamble like "Based on the transcript".`;

type ContentBlock = {
	type?: string;
	text?: string;
	name?: string;
	arguments?: unknown;
};

const clip = (s: string, max: number): string =>
	s.length <= max ? s : `${s.slice(0, max)}… [truncated ${s.length - max} chars]`;

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const block = part as ContentBlock;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "image") parts.push("[image]");
	}
	return parts.join("\n");
};

/** Flatten the session branch into a compact transcript: messages, tool calls, trimmed tool results. */
const buildTranscript = (branch: readonly unknown[]): string => {
	const sections: string[] = [];

	for (const raw of branch) {
		const entry = raw as {
			type?: string;
			message?: {
				role?: string;
				content?: unknown;
				toolName?: string;
				isError?: boolean;
			};
		};
		if (entry?.type !== "message" || !entry.message?.role) continue;
		const msg = entry.message;

		if (msg.role === "user") {
			const text = textOf(msg.content).trim();
			if (text) sections.push(`User: ${text}`);
		} else if (msg.role === "assistant") {
			const lines: string[] = [];
			const text = textOf(msg.content).trim();
			if (text) lines.push(`Assistant: ${text}`);
			if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (!part || typeof part !== "object") continue;
					const block = part as ContentBlock;
					if (block.type === "toolCall" && typeof block.name === "string") {
						const args =
							block.arguments === undefined
								? ""
								: clip(JSON.stringify(block.arguments), MAX_TOOL_ARGS_CHARS);
						lines.push(`Assistant called tool ${block.name}${args ? ` with ${args}` : ""}`);
					}
				}
			}
			if (lines.length > 0) sections.push(lines.join("\n"));
		} else if (msg.role === "toolResult") {
			const text = clip(textOf(msg.content).trim(), MAX_TOOL_RESULT_CHARS);
			if (text) sections.push(`Tool ${msg.toolName ?? "?"} result${msg.isError ? " (error)" : ""}: ${text}`);
		}
	}

	let transcript = sections.join("\n\n");
	if (transcript.length > MAX_TRANSCRIPT_CHARS) {
		const tail = transcript.slice(-(MAX_TRANSCRIPT_CHARS - HEAD_KEEP_CHARS - 64));
		transcript = `${transcript.slice(0, HEAD_KEEP_CHARS)}\n\n[... middle of the conversation trimmed for size ...]\n\n${tail}`;
	}
	return transcript;
};

const runBtw = async (
	question: string,
	transcript: string,
	ctx: ExtensionCommandContext,
): Promise<void> => {
	const model = ctx.model;
	if (!model) {
		ctx.ui.notify("No model selected", "error");
		return;
	}

	const controller = new AbortController();
	const messages = [
		{
			role: "user" as const,
			content: [
				{
					type: "text" as const,
					text: `<conversation>\n${transcript}\n</conversation>\n\nSide question: ${question}`,
				},
			],
			timestamp: Date.now(),
		},
	];

	await ctx.ui.custom<void>(
		(tui, theme, _kb, done) => {
			let closed = false;
			let phase: "thinking" | "answer" | "error" = "thinking";
			let answer = "";
			let errorMessage = "";
			let scrollTop = 0;
			let copiedUntil = 0;
			let spinnerFrame = 0;
			let spinnerTimer: ReturnType<typeof setInterval> | undefined;

			const markdown = new Markdown("", 1, 0, getMarkdownTheme());

			const stopSpinner = () => {
				if (spinnerTimer !== undefined) {
					clearInterval(spinnerTimer);
					spinnerTimer = undefined;
				}
			};

			const requestRender = () => {
				if (!closed) tui.requestRender();
			};

			spinnerTimer = setInterval(() => {
				if (phase !== "thinking" || closed) return;
				spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
				tui.requestRender();
			}, 250);

			const close = () => {
				if (closed) return;
				closed = true;
				stopSpinner();
				controller.abort();
				done(undefined);
			};

			const copyAnswer = () => {
				if (!answer.trim()) return;
				copiedUntil = Date.now() + 1600;
				copyToClipboard(answer).catch(() => {
					copiedUntil = Date.now() + 1600;
					ctx.ui.notify("Clipboard copy failed", "warning");
				});
				requestRender();
				setTimeout(requestRender, 1700);
			};

			const consume = async () => {
				try {
					const stream = ctx.modelRegistry.streamSimple(
						model,
						{ systemPrompt: SYSTEM_PROMPT, messages },
						{ signal: controller.signal },
					);
					for await (const event of stream) {
						if (closed) break;
						if (event.type === "text_delta") {
							if (phase === "thinking") {
								phase = "answer";
								stopSpinner();
							}
							answer += event.delta;
							markdown.setText(answer);
							requestRender();
						} else if (event.type === "text_end") {
							answer = event.content;
							markdown.setText(answer);
						} else if (event.type === "error") {
							phase = "error";
							stopSpinner();
							errorMessage = event.error?.errorMessage ?? `Request failed (${event.reason})`;
							requestRender();
						} else if (event.type === "done") {
							if (phase === "thinking") {
								// Model finished without any text (e.g. only thinking/tool calls).
								phase = "answer";
								stopSpinner();
								answer = event.message.errorMessage
									? event.message.errorMessage
									: "(no text answer)";
								markdown.setText(answer);
							}
							requestRender();
						}
					}
				} catch (err) {
					if (!closed) {
						phase = "error";
						stopSpinner();
						errorMessage = err instanceof Error ? err.message : String(err);
						requestRender();
					}
				} finally {
					stopSpinner();
				}
			};
			void consume();

			const renderBody = (width: number, themeFg: (color: string, text: string) => string): string[] => {
				const inner = Math.max(1, width - 2);
				const bodyMax = Math.max(4, Math.min(tui.terminal.rows - 6, 24));

				if (phase === "thinking") {
					const line = `${SPINNER_FRAMES[spinnerFrame]} Thinking… (Esc to cancel)`;
					return [truncateToWidth(` ${line}`, inner).padEnd(inner)];
				}
				if (phase === "error") {
					const line = themeFg("error", errorMessage || "Request failed");
					return [truncateToWidth(` ${line}`, inner).padEnd(inner)];
				}

				const lines = markdown.render(inner).map((l) => truncateToWidth(l, inner));
				const maxScroll = Math.max(0, lines.length - bodyMax);
				if (scrollTop > maxScroll) scrollTop = maxScroll;
				const visible = lines.slice(scrollTop, scrollTop + bodyMax);
				while (visible.length < bodyMax) visible.push("");
				return visible;
			};

			const component: Component = {
				render: (width: number): string[] => {
					const inner = Math.max(1, width - 2);
					const bodyMax = Math.max(4, Math.min(tui.terminal.rows - 6, 24));
					const modelLabel = `${model.provider}/${model.id}`;
					const lines = renderBody(width, (c, t) => theme.fg(c, t));

					// Top border with title.
					const title = ` /btw · ${modelLabel} `;
					const dashes = Math.max(0, inner - title.length);
					const left = Math.floor(dashes / 2);
					const top = theme.fg("accent", `┌${"─".repeat(left)}${title}${"─".repeat(dashes - left)}┐`);

					// Bottom border with hints.
					const bodyLineCount = markdown && phase !== "thinking" ? markdown.render(inner).length : 0;
					let hints: string;
					if (Date.now() < copiedUntil) {
						hints = " Copied! ";
					} else if (phase === "thinking") {
						hints = " Esc cancel ";
					} else if (phase === "error") {
						hints = " Esc close ";
					} else {
						const scrollInfo =
							bodyLineCount > bodyMax
								? ` · ${Math.min(scrollTop + 1, bodyLineCount)}-${Math.min(scrollTop + bodyMax, bodyLineCount)}/${bodyLineCount} `
								: " ";
						hints = ` Esc close · c copy · ↑↓ scroll${scrollInfo} `;
					}
					const hintDashes = Math.max(0, inner - hints.length);
					const bottom = theme.fg(
						"accent",
						`└${"─".repeat(Math.floor(hintDashes / 2))}${hints}${"─".repeat(hintDashes - Math.floor(hintDashes / 2))}┘`,
					);

					const framed = lines.map((l) => `${theme.fg("accent", "│")}${truncateToWidth(l, inner).padEnd(inner)}${theme.fg("accent", "│")}`);
					return [top, ...framed, bottom].map((l) => truncateToWidth(l, width));
				},
				handleInput: (data: string): void => {
					if (
						matchesKey(data, "escape") ||
						matchesKey(data, "ctrl+c") ||
						matchesKey(data, "return") ||
						matchesKey(data, "enter")
					) {
						close();
						return;
					}
					if (data === "c" || data === "C" || matchesKey(data, "c")) {
						copyAnswer();
						return;
					}
					const page = Math.max(2, Math.floor((Math.max(4, Math.min(tui.terminal.rows - 6, 24))) / 2));
					if (matchesKey(data, "up")) {
						scrollTop = Math.max(0, scrollTop - 1);
						requestRender();
					} else if (matchesKey(data, "down")) {
						scrollTop += 1;
						requestRender();
					} else if (matchesKey(data, "pageUp")) {
						scrollTop = Math.max(0, scrollTop - page);
						requestRender();
					} else if (matchesKey(data, "pageDown")) {
						scrollTop += page;
						requestRender();
					}
				},
				invalidate: (): void => {},
			};

			return component;
		},
		{ overlay: true, overlayOptions: { anchor: "center", width: "80%" } },
	);
};

export default function (pi: ExtensionAPI) {
	pi.registerCommand("btw", {
		description: "Ask a side question about this conversation (answer stays out of the chat)",
		handler: async (args, ctx) => {
			const question = (args ?? "").trim();
			if (!question) {
				ctx.ui.notify("Usage: /btw <question>", "warning");
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/btw requires the interactive TUI", "error");
				return;
			}

			const transcript = buildTranscript(ctx.sessionManager.getBranch());
			if (!transcript.trim()) {
				ctx.ui.notify("Nothing in this conversation yet to ask about", "warning");
				return;
			}

			await runBtw(question, transcript, ctx);
		},
	});
}
