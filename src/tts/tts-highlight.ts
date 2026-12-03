/**
 * TTS 朗读高亮：用 CM6 Decoration 实现，不影响编辑器选区
 * 在编辑模式和阅读模式下均生效
 *
 * 高亮范围与句子锚点都会随文档编辑（tr.changes）自动映射，
 * 避免编辑后偏移量停留在旧位置、导致高亮指向错误文本。
 */
import {
	ViewPlugin,
	ViewUpdate,
	Decoration,
	DecorationSet,
	EditorView,
} from '@codemirror/view';
import { RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';

/** 高亮颜色，由 main.ts 在设置变更时写入 */
export const highlightColor = { value: '#FFFACD' };

/** 当前高亮范围 effect */
export const setHighlightEffect = StateEffect.define<{ from: number; to: number } | null>();

/** 存储当前高亮范围的 StateField（编辑时按 changes 映射） */
const highlightField = StateField.define<{ from: number; to: number } | null>({
	create: () => null,
	update(value, tr) {
		for (const e of tr.effects) {
			if (e.is(setHighlightEffect)) return e.value;
		}
		if (!value || !tr.docChanged) return value;
		const from = tr.changes.mapPos(value.from, -1);
		const to = tr.changes.mapPos(value.to, 1);
		if (to <= from) return null;
		return { from, to };
	},
});

/** 句子锚点（文档绝对偏移），随文档编辑自动映射 */
export interface SentenceAnchor {
	from: number;
	to: number;
}

export const setAnchorsEffect = StateEffect.define<SentenceAnchor[] | null>();

const anchorsField = StateField.define<SentenceAnchor[]>({
	create: () => [],
	update(value, tr) {
		for (const e of tr.effects) {
			if (e.is(setAnchorsEffect)) return e.value ?? [];
		}
		if (!tr.docChanged || value.length === 0) return value;
		return value.map(a => {
			const from = tr.changes.mapPos(a.from, -1);
			const to = tr.changes.mapPos(a.to, 1);
			return { from, to: to > from ? to : from };
		});
	},
});

function buildDecorations(view: EditorView): DecorationSet {
	const range = view.state.field(highlightField);
	if (!range) return Decoration.none;

	const builder = new RangeSetBuilder<Decoration>();
	builder.add(
		Math.max(0, range.from),
		Math.min(view.state.doc.length, range.to),
		Decoration.mark({
			class: 'sh-tts-highlight',
			attributes: {
				style: `--tts-hl: ${highlightColor.value};`,
			},
		}),
	);
	return builder.finish();
}

const ttsHighlightPlugin = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = buildDecorations(view);
		}
		update(update: ViewUpdate) {
			if (update.docChanged || update.transactions.some(t => t.effects.some(e => e.is(setHighlightEffect)))) {
				this.decorations = buildDecorations(update.view);
			}
		}
	},
	{ decorations: v => v.decorations },
);

/** 在外部调用：设置高亮范围（编辑器内绝对偏移） */
export function highlightRange(view: EditorView | null, from: number, to: number) {
	if (!view) return;
	view.dispatch({
		effects: setHighlightEffect.of({ from, to }),
	});
}

/** 在外部调用：清除高亮 */
export function clearHighlight(view: EditorView | null) {
	if (!view) return;
	view.dispatch({
		effects: setHighlightEffect.of(null),
	});
}

/** 在外部调用：写入整批句子锚点（播放开始时调用一次） */
export function setSentenceAnchors(view: EditorView | null, anchors: SentenceAnchor[]) {
	if (!view) return;
	view.dispatch({
		effects: setAnchorsEffect.of(anchors),
	});
}

/** 在外部调用：读取当前（已随编辑映射过的）句子锚点 */
export function getSentenceAnchors(view: EditorView | null): SentenceAnchor[] {
	if (!view) return [];
	return view.state.field(anchorsField, false) ?? [];
}

/** 创建 CM6 扩展，由 main.ts 注册 */
export function createTtsHighlightExtension() {
	return [highlightField, anchorsField, ttsHighlightPlugin];
}
