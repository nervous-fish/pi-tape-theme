/**
 * tape — a Charm-flavoured skin for pi.
 *
 *   Tape layout    : header tape (pi · project · branch) and an editor status tape
 *                    (model · thinking · ctx% · cost), labels cut into a ╱ hatch.
 *   Signal working : no spinner row. While the agent runs, a charple→dolly shimmer
 *                    sweeps the hatch above the editor. Idle = grey hatch.
 *   Mono look      : greyscale body, one-line tool rows with right-aligned stats,
 *                    color only for meaning (pink = error/removed, mint = added).
 *
 * Pairs with themes/tape.json (selected automatically on start).
 * Commands: /tape (toggle on/off)
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
	type ToolRenderers,
	keyText,
} from "@earendil-works/pi-coding-agent";
import {
	type Color,
	type Component,
	type EditorTheme,
	type OverlayHandle,
	type TUI,
	Text,
	mixColors,
	parseColor,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

// ─── palette ───────────────────────────────────────────────────────────────
// Fixed brand colors (the shimmer and the "pi" cutout). Everything else comes from the theme.
const CHARPLE = parseColor("#6b50ff");
const DOLLY = parseColor("#ff60ff");
const INK = parseColor("#0f0e12"); // text on bright cutouts
const HATCH = "╱";

const SHIMMER_FPS = 30;
const SHIMMER_WIDTH = 22; // columns of the bright band
const SHIMMER_SPEED = 1.4; // columns per frame
const SPIN = ["◜", "◝", "◞", "◟"];

// ─── small helpers ─────────────────────────────────────────────────────────
const gradient = (a: Color, b: Color, n: number): Color[] =>
	Array.from({ length: n }, (_, i) => mixColors(a, b, n <= 1 ? 0 : i / (n - 1), "oklch"));

function homeify(p: string): string {
	const home = process.env.HOME;
	return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function shortPath(p: string | undefined, cwd: string): string {
	if (!p) return "";
	return p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : homeify(p);
}

function fmtDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	const s = ms / 1000;
	if (s < 10) return `${s.toFixed(1)}s`;
	if (s < 60) return `${Math.round(s)}s`;
	return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

function fmtTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

/** left …fill… right, clipped to width. Right side is dropped before left is truncated. */
function spread(left: string, right: string, width: number, fill = " "): string {
	const lw = visibleWidth(left);
	const rw = visibleWidth(right);
	if (lw + rw + 1 > width) {
		if (lw + 1 < width) return left + " ".repeat(width - lw);
		return truncateToWidth(left, width, "…", true);
	}
	return left + fill.repeat(width - lw - rw) + right;
}

function firstText(result: { content?: Array<{ type: string; text?: string }> } | undefined): string {
	const c = result?.content?.find((x) => x.type === "text");
	return c?.text ?? "";
}

// ─── the "tape": ╱ hatch with solid cutout labels ──────────────────────────
interface Cut {
	text: string;
	fg: Color;
	bg: Color;
	bold?: boolean;
	/** per-character background gradient (overrides bg) */
	grad?: [Color, Color];
}

function renderCut(theme: Theme, c: Cut): string {
	const s = ` ${c.text} `;
	if (!c.grad) return theme.style(s, { fg: c.fg, bg: c.bg, bold: c.bold });
	const g = gradient(c.grad[0], c.grad[1], s.length);
	return [...s].map((ch, i) => theme.style(ch, { fg: c.fg, bg: g[i], bold: c.bold })).join("");
}

function cutsWidth(cuts: Cut[]): number {
	return cuts.reduce((n, c) => n + visibleWidth(c.text) + 2, 0);
}

/**
 * Render a full-width tape. `hatchColors`, if given, colors each hatch cell individually
 * (used for the shimmer); otherwise the hatch is drawn in the theme's border color.
 */
function renderTape(
	theme: Theme,
	width: number,
	left: Cut[],
	right: Cut[],
	hatch: (n: number) => string,
): string {
	// drop right cuts, then left cuts (from the end) until it fits with ≥ 3 hatch cells
	const L = [...left];
	const R = [...right];
	const need = () => cutsWidth(L) + cutsWidth(R) + (L.length ? 1 : 0) + (R.length ? 1 : 0) + 3;
	while (need() > width && R.length) R.pop();
	while (need() > width && L.length > 1) L.pop();
	if (need() > width) return hatch(Math.max(0, width));
	const n = width - cutsWidth(L) - cutsWidth(R) - (L.length ? 1 : 0) - (R.length ? 1 : 0);
	return (
		L.map((c) => renderCut(theme, c)).join("") +
		(L.length ? " " : "") +
		hatch(n) +
		(R.length ? " " : "") +
		R.map((c) => renderCut(theme, c)).join("")
	);
}

// ─── shared state ──────────────────────────────────────────────────────────
interface State {
	enabled: boolean;
	working: boolean;
	frame: number;
	timer?: ReturnType<typeof setInterval>;
	tui?: TUI;
	branch?: string;
	ctx?: ExtensionContext;
	prevTheme?: string;
	/** pinned top tape (fullscreen only) */
	pin?: { tui: TUI; handle: OverlayHandle };
	/** input box prototype */
	input: InputStyle;
}

// ─── input box prototypes ──────────────────────────────────────────────────
const INPUT_STYLES = ["classic", "rail", "prompt", "frame", "ticket"] as const;
type InputStyle = (typeof INPUT_STYLES)[number];
const INPUT_BLURB: Record<InputStyle, string> = {
	classic: "original: hatch on top, status tape below",
	rail: "panel slab with a glowing gradient rail on the left",
	prompt: "no box, big ❯ prompt glyph + live mode/size cut",
	frame: "rounded gradient frame, status cut into the bottom edge",
	ticket: "slab with a solid 'you' tab cut into the top hatch",
};
const FC_START = "\x1b_pi:fc\x07";
const FC_END = "\x1b_pi:/fc\x07";

type Mode = "ask" | "cmd" | "bash";
const modeOf = (text: string): Mode => (text.startsWith("!") ? "bash" : text.startsWith("/") ? "cmd" : "ask");
const PLACEHOLDER: Record<Mode, string> = {
	ask: "ask anything…   / commands · ! shell · @ files",
	cmd: "",
	bash: "",
};

export default function tape(pi: ExtensionAPI) {
	const envStyle = process.env.TAPE_INPUT as InputStyle | undefined;
	const st: State = {
		enabled: true,
		working: false,
		frame: 0,
		input: envStyle && INPUT_STYLES.includes(envStyle) ? envStyle : "rail",
	};

	// ── shimmer animation ──
	const startShimmer = () => {
		st.working = true;
		if (st.timer) return;
		st.timer = setInterval(() => {
			st.frame++;
			st.tui?.requestRender();
		}, 1000 / SHIMMER_FPS);
	};
	const stopShimmer = () => {
		st.working = false;
		if (st.timer) clearInterval(st.timer);
		st.timer = undefined;
		st.tui?.requestRender();
	};

	pi.on("agent_start", () => startShimmer());
	pi.on("agent_settled", () => stopShimmer());
	pi.on("session_shutdown", () => {
		stopShimmer();
		unpin();
		st.tui = undefined;
	});

	// ── colors derived from the active theme ──
	const col = (theme: Theme) => {
		const c = theme.colors;
		return {
			hatch: c.border,
			text: c.text,
			hi: c.userMessageText,
			dim: c.dim,
			cut: c.userMessageBg,
			accent: c.accent,
			ink: INK,
		};
	};

	const hatchPlain = (theme: Theme) => (n: number) => theme.fg("border", HATCH.repeat(n));
	const hatchShimmer = (theme: Theme) => (n: number) => {
		if (!st.working) return hatchPlain(theme)(n);
		const band = gradient(CHARPLE, DOLLY, SHIMMER_WIDTH);
		const travel = n + SHIMMER_WIDTH * 2;
		const head = ((st.frame * SHIMMER_SPEED) % travel) - SHIMMER_WIDTH;
		let out = "";
		// group runs of the same color to keep the ANSI stream small
		let runColor: Color | undefined;
		let run = "";
		const flush = () => {
			if (run) out += runColor ? theme.style(run, { fg: runColor }) : theme.fg("border", run);
			run = "";
		};
		for (let i = 0; i < n; i++) {
			const d = i - head;
			const c = d >= 0 && d < SHIMMER_WIDTH ? band[Math.floor(d)] : undefined;
			if (c !== runColor) {
				flush();
				runColor = c;
			}
			run += HATCH;
		}
		flush();
		return out;
	};

	// ── stats (cached: recomputed when a turn ends, not on every shimmer frame) ──
	let costCache = 0;
	const refreshCost = (ctx: ExtensionContext) => {
		costCache = usageTotals(ctx).cost;
	};
	pi.on("turn_end", (_e, ctx) => refreshCost(ctx));
	pi.on("agent_settled", (_e, ctx) => refreshCost(ctx));
	const usageTotals = (ctx: ExtensionContext) => {
		let cost = 0;
		let input = 0;
		let output = 0;
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "message" && e.message.role === "assistant") {
				const m = e.message as AssistantMessage;
				cost += m.usage?.cost?.total ?? 0;
				input += m.usage?.input ?? 0;
				output += m.usage?.output ?? 0;
			}
		}
		return { cost, input, output };
	};

	// ── header ──
	// The top tape. In fullscreen mode pi's header scrolls with the transcript, so the tape is pinned
	// as a non-capturing overlay on row 0 instead, and the in-transcript header leaves that row blank.
	const isFullscreen = () => (pi.getSettings() as { tuiMode?: string }).tuiMode !== "regular";

	const topTape = (ctx: ExtensionContext, theme: Theme, width: number): string => {
		const k = col(theme);
		const project = ctx.cwd.split("/").filter(Boolean).pop() ?? "/";
		const left: Cut[] = [
			{ text: "pi", fg: k.ink, bg: CHARPLE, bold: true, grad: [CHARPLE, DOLLY] },
			{ text: project, fg: k.hi, bg: k.cut, bold: true },
		];
		const right: Cut[] = st.branch ? [{ text: st.branch, fg: k.dim, bg: k.cut }] : [];
		const pad = 1;
		const inner = Math.max(1, width - pad * 2);
		return " ".repeat(pad) + renderTape(theme, inner, left, right, hatchPlain(theme)) + " ".repeat(pad);
	};

	const unpin = () => {
		st.pin?.handle.hide();
		st.pin = undefined;
	};

	const pin = (ctx: ExtensionContext, tui: TUI) => {
		if (st.pin?.tui === tui) return;
		unpin();
		if (!isFullscreen()) return;
		const bar: Component = {
			render: (width: number) => [topTape(ctx, ctx.ui.theme, width)],
			invalidate() {},
		};
		const handle = tui.showOverlay(bar, { nonCapturing: true, anchor: "top-left", row: 0, col: 0, width: "100%" });
		st.pin = { tui, handle };
	};

	const installHeader = (ctx: ExtensionContext) => {
		ctx.ui.setHeader((tui, theme) => ({
			render(width: number): string[] {
				const pinned = isFullscreen();
				if (pinned) pin(ctx, tui);
				const pad = 1;
				// row 0 sits under the pinned tape; in regular mode the tape is drawn here instead
				const tapeLine = pinned ? "" : topTape(ctx, theme, width);
				// key hints in priority order; trailing ones drop when the line is too narrow
				const key = (id: string) => keyText(id as any).replace("escape", "esc");
				const hints: [string, string][] = [
					["/", "commands"],
					["!", "bash"],
					["@", "files"],
					[key("app.interrupt"), "interrupt"],
					[key("app.tools.expand"), "expand"],
					[key("app.thinking.cycle"), "thinking"],
					[key("app.model.select"), "model"],
					[key("app.editor.external"), "editor"],
					[`${key("app.clear")}/${key("app.exit")}`, "clear/exit"],
				];
				const sep = theme.fg("border", "  ·  ");
				let line = " ".repeat(pad) + theme.fg("dim", homeify(ctx.cwd)) + sep;
				let first = true;
				for (const [k, label] of hints) {
					if (!k) continue;
					const item = (first ? "" : "  ") + theme.fg("text", k) + theme.fg("dim", ` ${label}`);
					if (visibleWidth(line + item) > width - pad) break;
					line += item;
					first = false;
				}
				return [tapeLine, truncateToWidth(line, width), ""];
			},
			invalidate() {},
		}));
	};

	// ── editor: shimmer hatch on top, status tape at the bottom ──
	const installEditor = (ctx: ExtensionContext) => {
		ctx.ui.setWorkingVisible(false);
		ctx.ui.setFooter((tui, theme, footerData) => {
			st.tui = tui;
			const unsub = footerData.onBranchChange(() => {
				st.branch = footerData.getGitBranch() ?? undefined;
				tui.requestRender();
			});
			st.branch = footerData.getGitBranch() ?? undefined;
			return {
				dispose: unsub,
				invalidate() {},
				render(width: number): string[] {
					// extension statuses (from ctx.ui.setStatus) — one quiet line, only if any
					const statuses = [...footerData.getExtensionStatuses().values()].filter(Boolean);
					if (!statuses.length) return [];
					return [truncateToWidth("  " + statuses.join(theme.fg("border", "  ·  ")), width)];
				},
			};
		});

		// gutter width each style needs on the left/right of the text
		const gutterFor = (s: InputStyle) => (s === "classic" ? 1 : s === "frame" ? 3 : 4);

		class TapeEditor extends CustomEditor {
			constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
				super(tui, theme, keybindings, { paddingX: gutterFor(st.input) });
				st.tui = tui;
			}

			// pi pushes its editorPaddingX setting onto custom editors; the style decides the gutter.
			setPaddingX(_padding: number): void {
				super.setPaddingX(gutterFor(st.input));
			}

			/** mode accent pair: [from, to] */
			private accent(mode: Mode): [Color, Color] {
				const c = ctx.ui.theme.colors as Record<string, Color>;
				if (mode === "bash") return [c.bashMode, c.bashMode];
				if (mode === "cmd") return [c.mdLink, c.mdLink];
				return [CHARPLE, DOLLY];
			}

			/** working pulse 0..1 (0 when idle) */
			private pulse(): number {
				return st.working ? (Math.sin(st.frame / 6) + 1) / 2 : 0;
			}

			render(width: number): string[] {
				const style = st.input;
				if (this.getPaddingX() !== gutterFor(style)) super.setPaddingX(gutterFor(style));
				const lines = super.render(width);
				if (style === "classic") return lines;
				const n = (this as any).renderedVisibleLineCount as number;
				const pad = this.getPaddingX();
				const theme = ctx.ui.theme;
				const text = this.getText();
				const mode = modeOf(text);
				const [a, b] = this.accent(mode);
				const focused = this.focused;
				const k = col(theme);
				const slab = style === "rail" || style === "ticket";
				const slabBg = focused ? k.cut : (theme.colors as any).hatch ?? k.cut;
				const bgOpen = slab ? theme.style("\u0000", { bg: slabBg }).split("\u0000")[0] : "";

				for (let i = 0; i < n; i++) {
					let line = lines[1 + i];
					// placeholder ghost text on an empty prompt
					if (!text && i === 0 && PLACEHOLDER[mode]) {
						const end = line.indexOf(FC_END);
						if (end >= 0) {
							const room = Math.max(0, width - pad * 2 - 2);
							const ph = truncateToWidth(PLACEHOLDER[mode], room, "…");
							const ghost = theme.fg("dim", ph);
							line = line.slice(0, end + FC_END.length) + ghost + " ".repeat(Math.max(0, width - pad - 1 - visibleWidth(ph)));
						}
					}
					// strip the editor's plain-space padding and replace it with our gutters
					let body = line.slice(pad);
					let m = 0;
					while (m < pad && body.endsWith(" ")) {
						body = body.slice(0, -1);
						m++;
					}
					const t = n <= 1 ? 0 : i / (n - 1);
					const rowColor = mixColors(a, b, t, "oklch");
					const glow = mixColors(rowColor, k.hi, this.pulse() * 0.6, "oklch");
					let left = "";
					let right = " ".repeat(m);
					if (style === "rail") {
						const bar = theme.style("▌", { fg: focused ? glow : k.dim });
						const glyph = i === 0 ? theme.style(mode === "bash" ? "$" : mode === "cmd" ? "/" : "›", { fg: focused ? rowColor : k.dim, bg: slabBg, bold: true }) : theme.style(" ", { bg: slabBg });
						left = " " + bar + glyph + theme.style(" ", { bg: slabBg });
						right = theme.style(" ".repeat(Math.max(0, m - 1)), { bg: slabBg }) + (m ? " " : "");
					} else if (style === "ticket") {
						left = " " + theme.style("   ", { bg: slabBg });
						right = theme.style(" ".repeat(Math.max(0, m - 1)), { bg: slabBg }) + (m ? " " : "");
					} else if (style === "prompt") {
						const g = mode === "bash" ? "$" : mode === "cmd" ? "/" : "❯";
						left = i === 0
							? " " + theme.style(g, { fg: focused ? glow : k.dim, bold: true }) + "  "
							: " " + theme.fg("border", "┊") + "  ";
					} else if (style === "frame") {
						const [la, rb] = this.edgeColors(width, i + 1, n + 2);
						left = " " + theme.style("│", { fg: la }) + " ";
						const edge = theme.style("│", { fg: rb });
						right = m >= 2 ? " ".repeat(m - 2) + edge + " " : m === 1 ? edge : "";
					}
					if (slab) body = bgOpen + body.replaceAll("\x1b[49m", "\x1b[49m" + bgOpen).replaceAll("\x1b[0m", "\x1b[0m" + bgOpen) + "\x1b[49m";
					lines[1 + i] = left + body + right;
				}
				return lines;
			}

			/** frame: color of the left/right edge on a given row (vertical gradient, shimmer while working) */
			private edgeColors(_width: number, row: number, rows: number): [Color, Color] {
				const theme = ctx.ui.theme;
				const k = col(theme);
				if (!this.focused) return [k.dim, k.dim];
				const [a, b] = this.accent(modeOf(this.getText()));
				const t = rows <= 1 ? 0 : row / (rows - 1);
				return [mixColors(a, b, t * 0.5, "oklch"), mixColors(a, b, 0.5 + t * 0.5, "oklch")];
			}

			/** frame: a horizontal edge ╭───╮ with gradient + optional shimmer, label cuts embedded */
			private frameEdge(width: number, top: boolean, leftLabel: string, rightLabel: string): string {
				const theme = ctx.ui.theme;
				const k = col(theme);
				const inner = Math.max(2, width - 2);
				const [a, b] = this.accent(modeOf(this.getText()));
				const cells: string[] = [top ? "╭" : "╰", "─"];
				const lw = visibleWidth(leftLabel);
				const rw = visibleWidth(rightLabel);
				const fill = Math.max(0, inner - 4 - lw - rw);
				const rule = [...cells, ..." ".repeat(lw), ..."─".repeat(fill), ..." ".repeat(rw), "─", top ? "╮" : "╯"];
				const band = gradient(CHARPLE, DOLLY, SHIMMER_WIDTH);
				const travel = inner + SHIMMER_WIDTH * 2;
				const head = ((st.frame * SHIMMER_SPEED) % travel) - SHIMMER_WIDTH;
				let out = " ";
				let labelL = false;
				let labelR = false;
				for (let i = 0; i < rule.length; i++) {
					if (i === 2 && lw) {
						out += leftLabel;
						i += lw - 1;
						labelL = true;
						continue;
					}
					if (i === 2 + lw + fill && rw && !labelR) {
						out += rightLabel;
						i += rw - 1;
						labelR = true;
						continue;
					}
					const t = rule.length <= 1 ? 0 : i / (rule.length - 1);
					let c: Color = this.focused ? mixColors(a, b, top ? t : 1 - t, "oklch") : k.dim;
					if (!this.focused) c = (theme.colors as any).border;
					const d = i - head;
					if (st.working && d >= 0 && d < SHIMMER_WIDTH) c = mixColors(band[Math.floor(d)], k.hi, 0.35, "oklch");
					out += theme.style(rule[i], { fg: c });
				}
				void labelL;
				return out;
			}

			protected renderTopBorder(width: number, hidden: number): string {
				const theme = ctx.ui.theme;
				const style = st.input;
				const text = this.getText();
				const mode = modeOf(text);
				const k = col(theme);
				const [a, b] = this.accent(mode);
				const sizeCut = (): Cut[] => {
					if (!text) return [];
					const lines = text.split("\n").length;
					return [{ text: lines > 1 ? `${lines}L · ${text.length}c` : `${text.length}c`, fg: k.dim, bg: k.cut }];
				};
				if (style === "frame") {
					const lbl = theme.style(` ${mode} `, { fg: this.focused ? k.ink : k.dim, bg: this.focused ? a : k.cut, bold: true });
					const info = [hidden > 0 ? `↑ ${hidden}` : "", text ? `${text.length}c` : ""].filter(Boolean).join(" · ");
					return this.frameEdge(width, true, lbl, info ? theme.fg("dim", ` ${info} `) : "");
				}
				if (style === "prompt" || style === "ticket") {
					const inner = Math.max(1, width - 2);
					const left: Cut[] = [];
					if (style === "ticket") {
						const label = mode === "ask" ? "› you" : mode === "cmd" ? "/ command" : "$ shell";
						left.push(this.focused
							? { text: label, fg: k.ink, bg: a, bold: true, grad: [a, b] }
							: { text: label, fg: k.dim, bg: k.cut });
					} else if (mode !== "ask") {
						left.push({ text: mode === "cmd" ? "command" : "shell", fg: k.ink, bg: a, bold: true });
					}
					const right: Cut[] = [...(hidden > 0 ? [{ text: `↑ ${hidden}`, fg: k.dim, bg: k.cut }] : []), ...sizeCut()];
					return " " + renderTape(theme, inner, left, right, hatchShimmer(theme));
				}
				if (style === "rail") {
					const inner = Math.max(1, width - 2);
					const right: Cut[] = hidden > 0 ? [{ text: `↑ ${hidden}`, fg: k.dim, bg: k.cut }] : [];
					return " " + renderTape(theme, inner, sizeCut(), right, hatchShimmer(theme));
				}
				const pad = 1;
				const inner = Math.max(1, width - pad * 2);
				let line = hatchShimmer(theme)(inner);
				if (hidden > 0) {
					const tag = theme.fg("dim", ` ↑ ${hidden} `);
					line = hatchShimmer(theme)(Math.max(0, inner - visibleWidth(tag))) + tag;
				}
				return " ".repeat(pad) + line;
			}

			protected renderBottomBorder(width: number, hidden: number): string {
				const theme = ctx.ui.theme;
				const k = col(theme);
				if (st.input === "frame") {
					const model = ctx.model?.id ?? "no model";
					const thinking = pi.getThinkingLevel();
					const pct = ctx.getContextUsage()?.percent;
					const l =
						theme.style(` ${model} `, { fg: k.ink, bg: k.hi, bold: true }) +
						(thinking && thinking !== "off" ? theme.style(` ${thinking} `, { fg: k.dim, bg: k.cut }) : "");
					const bits: string[] = [];
					if (hidden > 0) bits.push(theme.fg("dim", `↓ ${hidden}`));
					if (pct !== null && pct !== undefined) bits.push(theme.style(`${Math.round(pct)}%`, { fg: pct >= 80 ? k.accent : k.text, bold: pct >= 80 }));
					if (costCache > 0) bits.push(theme.fg("dim", `$${costCache.toFixed(2)}`));
					const r = bits.length ? " " + bits.join(theme.fg("dim", " · ")) + " " : "";
					return this.frameEdge(width, false, l, r);
				}
				const pad = 1;
				const inner = Math.max(1, width - pad * 2);
				const model = ctx.model?.id ?? "no model";
				const thinking = pi.getThinkingLevel();
				const usage = ctx.getContextUsage();
				const pct = usage?.percent;
				const cost = costCache;

				const left: Cut[] = [{ text: model, fg: k.ink, bg: k.hi, bold: true }];
				if (thinking && thinking !== "off") left.push({ text: thinking, fg: k.dim, bg: k.cut });
				const right: Cut[] = [];
				if (hidden > 0) right.push({ text: `↓ ${hidden}`, fg: k.dim, bg: k.cut });
				if (pct !== null && pct !== undefined) {
					const hot = pct >= 80;
					right.push({ text: `${Math.round(pct)}%`, fg: hot ? k.ink : k.accent, bg: hot ? k.accent : k.cut, bold: true });
				}
				if (cost > 0) right.push({ text: `$${cost.toFixed(2)}`, fg: k.dim, bg: k.cut });
				return " ".repeat(pad) + renderTape(theme, inner, left, right, hatchPlain(theme));
			}
		}

		ctx.ui.setEditorComponent((tui, theme, keybindings) => new TapeEditor(tui, theme, keybindings));
	};

	// ── working indicator & hidden thinking label: quiet ──
	const installMisc = (ctx: ExtensionContext) => {
		ctx.ui.setHiddenThinkingLabel("thinking…");
	};

	// ── tool rows: one line, mono, right-aligned stats ──
	class ToolRow implements Component {
		constructor(private readonly draw: (width: number) => string[]) {}
		render(width: number): string[] {
			return this.draw(width);
		}
		invalidate(): void {}
	}

	const summarizeArgs = (toolName: string, args: any, cwd: string): string => {
		if (!args || typeof args !== "object") return "";
		switch (toolName) {
			case "read":
			case "write":
			case "edit":
				return shortPath(args.path ?? args.file_path, cwd);
			case "bash":
				return String(args.command ?? "").split("\n")[0];
			case "grep":
			case "find":
				return [args.pattern, args.path && shortPath(args.path, cwd)].filter(Boolean).join("  ");
			case "ls":
				return shortPath(args.path ?? ".", cwd);
		}
		// generic: first string-valued arg
		for (const v of Object.values(args)) {
			if (typeof v === "string" && v.trim()) return v.split("\n")[0];
		}
		return "";
	};

	const resultStat = (toolName: string, args: any, result: any, isError: boolean): string => {
		const text = firstText(result);
		if (isError) {
			const m = text.match(/exited with code (\d+)/);
			return m ? `exit ${m[1]}` : "error";
		}
		switch (toolName) {
			case "read": {
				const n = text ? text.split("\n").length : 0;
				return n ? `${n}L` : "";
			}
			case "edit": {
				const diff: string = result?.details?.diff ?? "";
				let add = 0;
				let del = 0;
				for (const l of diff.split("\n")) {
					if (l.startsWith("+")) add++;
					else if (l.startsWith("-")) del++;
				}
				return add || del ? `+${add} −${del}` : "ok";
			}
			case "write": {
				const n = String(args?.content ?? "").split("\n").length;
				return `${n}L`;
			}
			case "bash": {
				const n = text.trim() ? text.trimEnd().split("\n").length : 0;
				return n ? `${n} lines` : "ok";
			}
		}
		return "ok";
	};

	type RowState = { startedAt?: number; tick?: ReturnType<typeof setInterval>; stat?: string };

	const toolRenderer = (toolName: string, next: () => ToolRenderers | undefined): ToolRenderers | undefined => {
		if (!st.enabled) return next();
		const base = next();
		const label = toolName.replace(/^mcp__.+?__/, "");
		return {
			renderShell: "self",
			// One line per tool: glyph · verb · subject ……… stat. renderResult only stores the stat in the
			// shared row state; the call row draws lazily at render time, so it picks the stat up.
			renderCall(args, theme, context) {
				const s = context.state as RowState;
				if (context.executionStarted && s.startedAt === undefined) s.startedAt = Date.now();
				return new ToolRow((width) => {
					const pad = " ".repeat(Math.max(1, context.outputPad));
					const errored = context.isError;
					const done = s.stat !== undefined || errored;
					const running = context.executionStarted && !done;
					if (running && !s.tick) s.tick = setInterval(() => context.invalidate(), 200);
					if (!running && s.tick) {
						clearInterval(s.tick);
						s.tick = undefined;
					}
					const glyph = errored
						? theme.fg("error", "✕")
						: running
							? theme.fg("userMessageText", SPIN[Math.floor(Date.now() / 150) % SPIN.length])
							: theme.fg("dim", "·");
					const name = theme.fg("dim", label.length < 5 ? label.padEnd(5) : label);
					const what = summarizeArgs(toolName, args, context.cwd);
					const whatStyled = theme.fg(running ? "userMessageText" : "text", what);
					let stat = "";
					if (done) stat = theme.fg(errored ? "error" : "dim", s.stat ?? "error");
					else if (running) stat = theme.fg("dim", fmtDuration(Date.now() - (s.startedAt ?? Date.now())));
					else stat = theme.fg("dim", "…");
					return [spread(`${pad}${glyph} ${name} ${whatStyled}`, `${stat}${pad}`, width)];
				});
			},
			renderResult(result, options, theme, context) {
				const s = context.state as RowState;
				const isError = context.isError;
				if (!options.isPartial || isError) {
					const stat = resultStat(toolName, context.args, result, isError);
					s.stat = [stat, fmtDuration(context.durationMs)].filter(Boolean).join(" · ");
				}
				// Body only when expanded (ctrl+o) or on error: the original renderer, behind a hairline.
				const showBody = options.expanded || (isError && !options.isPartial);
				if (!showBody) return new ToolRow(() => []);
				let body: Component | undefined;
				if (base?.renderResult) {
					try {
						body = base.renderResult(result, options, theme, context);
					} catch {
						body = undefined;
					}
				}
				if (!body) {
					const lines = firstText(result as any).split("\n");
					const shown = options.expanded ? lines : lines.slice(-6);
					body = new Text(shown.map((l) => theme.fg("toolOutput", l)).join("\n"), 0, 0);
				}
				const b = body;
				return new ToolRow((width) =>
					b.render(Math.max(10, width - 6)).map((l) => `    ${theme.fg("border", "│")} ${l}`),
				);
			},
		};
	};
	pi.registerToolRenderer(toolRenderer);

	// ── lifecycle ──
	const enable = (ctx: ExtensionContext) => {
		st.ctx = ctx;
		if (ctx.mode !== "tui") return;
		const current = ctx.ui.theme.name;
		if (current !== "tape") {
			st.prevTheme = current;
			const r = ctx.ui.setTheme("tape");
			if (!r.success) ctx.ui.notify(`tape: theme not found (${r.error ?? "?"})`, "warning");
		}
		installHeader(ctx);
		installEditor(ctx);
		installMisc(ctx);
	};

	const disable = (ctx: ExtensionContext) => {
		stopShimmer();
		unpin();
		ctx.ui.setHeader(undefined);
		ctx.ui.setFooter(undefined);
		ctx.ui.setEditorComponent(undefined);
		ctx.ui.setWorkingVisible(true);
		ctx.ui.setHiddenThinkingLabel();
		ctx.ui.setTheme(st.prevTheme ?? "system");
	};

	pi.on("session_start", (_e, ctx) => {
		refreshCost(ctx);
		if (st.enabled) enable(ctx);
	});

	pi.registerCommand("tape", {
		description: "Toggle the tape skin",
		getArgumentCompletions: (prefix: string) => {
			const parts = prefix.trimStart().split(/\s+/);
			if (parts.length <= 1) return [{ value: "input ", label: "input", description: "switch input box prototype" }].filter((x) => x.value.startsWith(parts[0] ?? ""));
			if (parts[0] !== "input") return null;
			return INPUT_STYLES.filter((s) => s.startsWith(parts[1] ?? "")).map((s) => ({ value: `input ${s}`, label: s, description: INPUT_BLURB[s] }));
		},
		handler: async (args, ctx) => {
			const [sub, name] = (args ?? "").trim().split(/\s+/);
			if (sub === "input") {
				let next = name as InputStyle | undefined;
				if (!next) {
					const i = INPUT_STYLES.indexOf(st.input);
					next = INPUT_STYLES[(i + 1) % INPUT_STYLES.length];
				}
				if (!INPUT_STYLES.includes(next)) {
					ctx.ui.notify(`tape: unknown input style "${name}" — ${INPUT_STYLES.join(", ")}`, "warning");
					return;
				}
				st.input = next;
				st.tui?.requestRender();
				ctx.ui.notify(`input: ${next} — ${INPUT_BLURB[next]}`, "info");
				return;
			}
			st.enabled = !st.enabled;
			if (st.enabled) enable(ctx);
			else disable(ctx);
			ctx.ui.notify(`tape ${st.enabled ? "on" : "off"} — tool rows update on new calls`, "info");
		},
	});
}
