/**
 * TTS 播放器：调度 Edge-TTS 和 Web Speech，管理播放状态，控制编辑器高亮
 *
 * 生成策略：滑动窗口预取（当前批 + 后续 N 批，N 由设置决定），不再一次性生成全文。
 * 换批前会预加载/预解码下一批音频，减少换段缓冲空档。
 * 播放前用“文本签名”校验当前批内容是否被编辑过，变了就重生成，
 * 保证朗读内容与高亮文本一致。
 */
import { App, MarkdownView, Notice } from 'obsidian';
import { EditorView } from '@codemirror/view';
import type { SidebarHomeSettings } from '../settings';
import { cleanMarkdownForTts } from './markdown-cleaner';
import { splitSentences, findSentenceOffsets } from './sentence-splitter';
import { generateEdgeTts } from './edge-tts';
import {
	highlightRange,
	clearHighlight as clearCmHighlight,
	setSentenceAnchors,
	getSentenceAnchors,
} from './tts-highlight';

export type PlayState = 'idle' | 'generating' | 'playing' | 'paused' | 'stopped';

/** 每批句子数 */
const BATCH_SIZE = 5;

interface TtsChunk {
	/** 起始句子全局下标 */
	start: number;
	/** 本批原始句子数 */
	count: number;
	/** 文本签名（清洗后），用于播放前校验内容是否被编辑 */
	sig: string;
}

export class TtsPlayer {
	private app: App;
	private settings: SidebarHomeSettings;
	private audioEl: HTMLAudioElement | null = null;
	private state: PlayState = 'idle';
	private aborted = false; // 中断标志，防止重复播放
	private sentences: string[] = [];
	private sentenceAnchors: Array<{ from: number; to: number }> = [];
	private currentSentenceIndex: number = -1;
	private fullText: string = '';
	private activeCm: EditorView | null = null;
	/** 本次朗读起点在整篇文档中的字符偏移，用于整篇进度百分比 */
	private startAnchorOffset: number = 0;
	/** 语速被修改过：下一批起按新语速重新生成 */
	private speedDirty = false;
	/** 播放会话号：每次停止/重新朗读都 +1，用于让旧会话的异步流程立即失效 */
	private playSession = 0;
	/** 当前音频播放 promise 的 resolve，stop() 时用于解除等待 */
	private pendingResolve: (() => void) | null = null;
	/** 已创建但尚未播放完的对象 URL，stop() 时统一回收 */
	private preparedUrls = new Set<string>();

	// 回调
	onStateChange: ((state: PlayState) => void) | null = null;
	onSentenceChange: ((index: number, total: number) => void) | null = null;

	constructor(app: App, settings: SidebarHomeSettings) {
		this.app = app;
		this.settings = settings;
	}

	getState(): PlayState {
		return this.state;
	}

	/** 更新语速；播放中时让后续批次按新语速重新生成 */
	setSpeed(speed: number) {
		this.settings.ttsSpeed = speed;
		this.speedDirty = true;
	}

	/**
	 * 整篇文档进度百分比：按当前句子在全文中的字符位置计算，
	 * 从中间开始朗读时也不会从 0% 起算。
	 */
	getProgressPercent(): number {
		const idx = this.currentSentenceIndex;
		const cm = this.activeCm;
		const docLen = cm ? cm.state.doc.length : this.fullText.length;
		const anchors = cm ? getSentenceAnchors(cm) : this.sentenceAnchors;

		if (anchors.length > 0 && docLen > 0) {
			const a = idx >= 0 ? anchors[idx] : anchors[0];
			const pos = a ? a.from : this.startAnchorOffset;
			return Math.max(0, Math.min(100, (pos / docLen) * 100));
		}

		// 兜底：没有锚点（如 Web Speech 选中朗读）时按句子比例
		if (this.sentences.length > 0 && idx >= 0) {
			return ((idx + 1) / this.sentences.length) * 100;
		}
		return 0;
	}

	private setState(state: PlayState) {
		this.state = state;
		this.onStateChange?.(state);
	}

	async playFullNote(mdText: string, startOffset?: number) {
		this.stop();
		this.aborted = false;
		const session = this.playSession;
		const stale = () => this.aborted || session !== this.playSession;

		const baseOffset = startOffset && startOffset > 0 ? startOffset : 0;
		const baseMd = baseOffset ? mdText.slice(baseOffset) : mdText;
		const plain = cleanMarkdownForTts(baseMd);
		if (!plain) return;

		this.sentences = splitSentences(plain);
		if (this.sentences.length === 0) return;

		const offsets = findSentenceOffsets(baseMd, this.sentences);
		this.sentenceAnchors = offsets.map(o => ({ from: o.start + baseOffset, to: o.end + baseOffset }));
		this.startAnchorOffset = this.sentenceAnchors[0]?.from ?? baseOffset;
		this.currentSentenceIndex = -1;
		this.fullText = mdText;

		// 捕获当前编辑器，把锚点写入 CM6（之后随编辑自动映射）
		this.activeCm = this.getCmView();
		if (this.activeCm) setSentenceAnchors(this.activeCm, this.sentenceAnchors);

		// 构建批次，并用“原始文档区间清洗”作为签名（与播放前校验口径一致）
		const chunks: TtsChunk[] = [];
		for (let i = 0; i < this.sentences.length; i += BATCH_SIZE) {
			const count = Math.min(BATCH_SIZE, this.sentences.length - i);
			const from = this.sentenceAnchors[i].from;
			const to = this.sentenceAnchors[i + count - 1].to;
			const raw = mdText.slice(from, to);
			const sig = cleanMarkdownForTts(raw) || this.sentences.slice(i, i + count).join('。');
			chunks.push({ start: i, count, sig });
		}

		this.setState('generating');

		const generated = new Map<number, ArrayBuffer>();
		let nextToGen = 0;
		let prefetchChain: Promise<void> = Promise.resolve();
		const lookahead = Math.max(1, Math.floor(this.settings.ttsPrefetch || 3));
		const prepared = new Map<number, { audio: HTMLAudioElement; url: string }>();
		let playingIndex = -1;

		const prepare = (idx: number) => {
			if (prepared.has(idx)) return;
			const b = generated.get(idx);
			if (b) prepared.set(idx, this.makePrepared(b));
		};

		const discardPreparedFrom = (idx: number) => {
			for (const [i, pr] of Array.from(prepared.entries())) {
				if (i >= idx) {
					try { URL.revokeObjectURL(pr.url); } catch { /* 忽略 */ }
					this.preparedUrls.delete(pr.url);
					prepared.delete(i);
				}
			}
		};

		const generateChunk = async (k: number): Promise<ArrayBuffer> => {
			console.log('[TTS-Player] 生成批次', k + 1, '/', chunks.length);
			return generateEdgeTts(this.buildSsmlFromText(chunks[k].sig), {
				voice: this.settings.ttsEdgeVoice,
				rate: String(this.settings.ttsSpeed),
				pitch: '+0Hz',
			});
		};

		// 生成单批；失败返回 false，保留 nextToGen 以便重试
		const tryGenerate = async (k: number): Promise<boolean> => {
			if (stale()) return false;
			if (generated.has(k)) return true;
			try {
				const buf = await generateChunk(k);
				if (stale()) return false;
				generated.set(k, buf);
				nextToGen = Math.max(nextToGen, k + 1);
				if (k === playingIndex + 1) prepare(k);
				return true;
			} catch (e) {
				console.error('[TTS-Player] 批次生成失败', k, e);
				return false;
			}
		};

		// 单一串行预取链：同一时刻只有一个生成任务；失败时保留游标，后续重试
		const prefetchTo = (targetExclusive: number) => {
			const end = Math.min(targetExclusive, chunks.length);
			prefetchChain = prefetchChain.then(async () => {
				while (nextToGen < end) {
					if (stale()) return;
					const k = nextToGen;
					if (generated.has(k)) { nextToGen = k + 1; continue; }
					const ok = await tryGenerate(k);
					if (!ok) return; // 保留 nextToGen，下次再试
				}
			});
			return prefetchChain;
		};

		// 确保某批就绪：先靠预取；超过一定时间仍缺就同步重试，避免无限等待
		const ensureChunk = async (k: number): Promise<boolean> => {
			for (let attempt = 0; attempt < 120; attempt++) {
				if (stale()) return false;
				if (generated.has(k)) return true;
				if (attempt % 20 === 0) void prefetchTo(k + 1 + lookahead);
				if (attempt === 8 || attempt === 30) {
					await tryGenerate(k);
				}
				await new Promise(r => setTimeout(r, 100));
			}
			return generated.has(k);
		};

		try {
			// 首块同步生成，尽快出声
			const first = await generateChunk(0);
			if (stale()) return;
			generated.set(0, first);
			nextToGen = 1;
			void prefetchTo(1 + lookahead);

			for (let k = 0; k < chunks.length; k++) {
				if (stale()) { this.clearHighlight(); return; }

				// 语速被修改：丢弃当前及后续已生成的音频，按新语速重做
				if (this.speedDirty) {
					this.speedDirty = false;
					for (const idx of Array.from(generated.keys())) {
						if (idx >= k) generated.delete(idx);
					}
					discardPreparedFrom(k);
					if (k < nextToGen) nextToGen = k;
				}

				// 等待本批就绪（带重试与超时，不会死等）
				const ready = await ensureChunk(k);
				if (!ready) {
					if (stale()) return;
					new Notice('朗读中断：音频生成失败，请重试');
					this.setState('stopped');
					return;
				}

				const buf = generated.get(k)!;
				generated.delete(k);

				// 当前批直接用预加载好的 Audio；同时预加载下一批
				const current = prepared.get(k) ?? this.makePrepared(buf);
				prepared.delete(k);

				// 后台继续预取后续窗口
				void prefetchTo(k + 1 + lookahead);
				prepare(k + 1);

				// 播放当前批
				playingIndex = k;
				await this.playChunk(buf, k, chunks, stale, current);
				if (stale()) { this.clearHighlight(); return; }
			}

			this.clearHighlight();
			this.setState('stopped');
		} catch (e) {
			console.error('[TTS-Player] Edge-TTS 失败:', e);
			this.cleanupAudio();
			new Notice('Edge-TTS 不可用，降级到本地语音');
			await this.playWithWebSpeech();
		}
	}

	/** 播放单批音频，按字符比例高亮批内句子 */
	private playChunk(buffer: ArrayBuffer, chunkIndex: number, chunks: TtsChunk[], isStale: () => boolean, prepared?: { audio: HTMLAudioElement; url: string }): Promise<void> {
		return new Promise<void>((resolve) => {
			if (isStale()) { resolve(); return; }

			const audio = prepared
				? prepared.audio
				: new Audio(URL.createObjectURL(new Blob([buffer], { type: 'audio/mpeg' })));
			const url = prepared ? prepared.url : audio.src;
			this.preparedUrls.add(url);
			this.audioEl = audio;

			const finish = () => {
				URL.revokeObjectURL(url);
				this.preparedUrls.delete(url);
				if (this.audioEl === audio) this.audioEl = null;
				if (this.pendingResolve === finish) this.pendingResolve = null;
				resolve();
			};
			this.pendingResolve = finish;

			const chunk = chunks[chunkIndex];
			const chunkSents = this.sentences.slice(chunk.start, chunk.start + chunk.count);
			const totalChars = chunkSents.reduce((s, t) => s + t.length, 0) || 1;

			audio.addEventListener('timeupdate', () => {
				if (isStale() || this.audioEl !== audio || !audio.duration) return;
				const progress = audio.currentTime / audio.duration;
				let sum = 0;
				for (let i = 0; i < chunkSents.length; i++) {
					sum += chunkSents[i].length;
					if (progress <= sum / totalChars || i === chunkSents.length - 1) {
						const globalIdx = chunk.start + i;
						if (globalIdx !== this.currentSentenceIndex) {
							this.currentSentenceIndex = globalIdx;
							this.highlightSentence(globalIdx);
							this.onSentenceChange?.(globalIdx, this.sentences.length);
						}
						break;
					}
				}
			});

			const fail = (msg: string) => {
				if (isStale()) { finish(); return; }
				console.error('[TTS-Player] 播放失败:', msg);
				// 不再继续往后生成，避免音频不可播时瞬间把整篇都请求完
				this.aborted = true;
				this.cleanupAudio();
				this.setState('stopped');
				new Notice('朗读中断：' + msg);
				finish();
			};

			audio.addEventListener('error', () => fail('音频解码或播放出错'), { once: true });

			audio.addEventListener('ended', () => {
				// 空/无效音频不前进，避免瞬间跳过整篇、把后续批次全部生成
				if (!audio.duration || audio.duration < 0.05) { fail('音频为空'); return; }
				finish();
			}, { once: true });

			this.setState('playing');
			try {
				const p = audio.play();
				if (p && typeof p.catch === 'function') {
					p.catch(() => fail('无法自动播放'));
				}
			} catch (e) {
				fail('无法自动播放');
			}
		});
	}

	playSelection(text: string) {
		this.stop();
		const plainText = cleanMarkdownForTts(text);
		if (!plainText) return;

		this.sentences = splitSentences(plainText);
		if (this.sentences.length === 0) return;

		this.fullText = plainText;
		this.startAnchorOffset = 0;
		this.currentSentenceIndex = 0;
		this.speakWithWebSpeech(plainText, () => this.setState('stopped'));
		this.setState('playing');
	}

	/**
	 * 从选中文本所在的完整句子开始，一直读到文末
	 */
	playFromSelection(fullMdText: string, selectedText: string) {
		this.stop();

		const selStart = fullMdText.indexOf(selectedText);
		if (selStart < 0) {
			this.playFullNote(fullMdText);
			return;
		}

		const before = fullMdText.slice(0, selStart);
		const sentenceStartPattern = /[。！？；!?;…\.\n](?=[^。！？；!?;…\.\n]*$)/;
		const match = before.match(sentenceStartPattern);
		const sentenceStart = match ? match.index! + 1 : 0;

		this.playFullNote(fullMdText, sentenceStart);
	}

	pause() {
		if (this.audioEl && this.state === 'playing') {
			this.audioEl.pause();
			this.setState('paused');
		} else if (this.state === 'playing') {
			window.speechSynthesis.pause();
			this.setState('paused');
		}
	}

	resume() {
		if (this.audioEl && this.state === 'paused') {
			this.audioEl.play();
			this.setState('playing');
		} else if (this.state === 'paused') {
			window.speechSynthesis.resume();
			this.setState('playing');
		}
	}

	stop() {
		this.playSession++;
		this.aborted = true;
		if (this.audioEl) {
			this.audioEl.pause();
			this.cleanupAudio();
		}
		// 解除正在等待音频结束的 playChunk
		this.pendingResolve?.();
		this.pendingResolve = null;

		window.speechSynthesis.cancel();
		for (const url of this.preparedUrls) {
			try { URL.revokeObjectURL(url); } catch { /* 忽略 */ }
		}
		this.preparedUrls.clear();
		this.clearHighlight();
		this.setState('stopped');
		this.sentences = [];
		this.sentenceAnchors = [];
		this.activeCm = null;
		this.currentSentenceIndex = -1;
		this.startAnchorOffset = 0;
	}

	private cleanupAudio() {
		if (this.audioEl) {
			const src = this.audioEl.src;
			if (src.startsWith('blob:')) {
				URL.revokeObjectURL(src);
				this.preparedUrls.delete(src);
			}
			this.audioEl = null;
		}
	}

	/** 用已有的 ArrayBuffer 创建并预加载一个 Audio，供换批时直接播放 */
	private makePrepared(buffer: ArrayBuffer): { audio: HTMLAudioElement; url: string } {
		const url = URL.createObjectURL(new Blob([buffer], { type: 'audio/mpeg' }));
		this.preparedUrls.add(url);
		const audio = new Audio(url);
		audio.preload = 'auto';
		try { audio.load(); } catch { /* 忽略预加载失败 */ }
		return { audio, url };
	}

	// ========== Web Speech 降级 ==========

	private async playWithWebSpeech() {
		if (this.sentences.length === 0) return;
		return new Promise<void>((resolve) => {
			let idx = 0;
			const speakNext = () => {
				if (this.aborted || idx >= this.sentences.length || this.state === 'stopped') {
					this.setState('stopped');
					this.clearHighlight();
					resolve();
					return;
				}
				this.currentSentenceIndex = idx;
				this.highlightSentence(idx);
				this.onSentenceChange?.(idx, this.sentences.length);
				this.speakWithWebSpeech(this.sentences[idx], () => {
					idx++;
					speakNext();
				});
			};
			this.setState('playing');
			speakNext();
		});
	}

	private speakWithWebSpeech(text: string, onEnd: () => void) {
		const utterance = new SpeechSynthesisUtterance(text);
		utterance.lang = 'zh-CN';
		utterance.rate = this.settings.ttsSpeed;

		if (this.settings.ttsVoice) {
			const voices = window.speechSynthesis.getVoices();
			const match = voices.find(v => v.voiceURI === this.settings.ttsVoice);
			if (match) {
				utterance.voice = match;
			}
		}

		utterance.onend = () => onEnd();
		utterance.onerror = (e) => {
			console.error('[TTS-Player] Web Speech 播放失败:', e);
			onEnd();
		};
		window.speechSynthesis.speak(utterance);
	}

	// ========== SSML 构建 ==========

	/** 由纯文本构建完整 SSML（会自行分句并用句号连接） */
	private buildSsmlFromText(text: string): string {
		let parts = splitSentences(text);
		if (parts.length === 0) parts = [text];
		const escaped = parts.map(s => this.escapeXml(this.sanitizeText(s))).join('。');
		return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><voice name="${this.settings.ttsEdgeVoice}"><prosody rate="${this.settings.ttsSpeed}" pitch="+0Hz">${escaped}</prosody></voice></speak>`;
	}

	/** 移除 XML 不兼容字符（对齐 Python edge-tts 的 remove_incompatible_characters） */
	private sanitizeText(s: string): string {
		let result = '';
		for (let i = 0; i < s.length; i++) {
			const code = s.charCodeAt(i);
			if ((code >= 0 && code <= 8) || (code >= 11 && code <= 12) || (code >= 14 && code <= 31)) {
				result += ' ';
			} else {
				result += s[i];
			}
		}
		return result;
	}

	private escapeXml(s: string): string {
		return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
	}

	// ========== 编辑器高亮 ==========

	private getCmView(): EditorView | null {
		const activeLeaf = this.app.workspace.activeLeaf;
		if (activeLeaf && activeLeaf.view instanceof MarkdownView) {
			const cm = (activeLeaf.view.editor as unknown as { cm: EditorView }).cm;
			if (cm) return cm;
		}
		const leaves = this.app.workspace.getLeavesOfType('markdown');
		// 优先可见的 markdown leaf
		for (const leaf of leaves) {
			const v = leaf.view;
			if (v instanceof MarkdownView) {
				const containerEl = (leaf as any).containerEl as HTMLElement | undefined;
				if (containerEl && containerEl.isConnected && containerEl.offsetParent !== null) {
					return (v.editor as unknown as { cm: EditorView }).cm ?? null;
				}
			}
		}
		for (const leaf of leaves) {
			if (leaf.view instanceof MarkdownView) {
				return (leaf.view.editor as unknown as { cm: EditorView }).cm ?? null;
			}
		}
		return null;
	}

	private highlightSentence(index: number) {
		if (index < 0) return;
		const cm = this.activeCm ?? this.getCmView();
		if (!cm) return;

		const anchors = getSentenceAnchors(cm);
		const a = anchors[index] ?? this.sentenceAnchors[index];
		if (!a) return;

		const docLen = cm.state.doc.length;
		const from = Math.max(0, Math.min(a.from, docLen));
		const to = Math.max(from, Math.min(a.to, docLen));
		if (to > from) highlightRange(cm, from, to);
	}

	private clearHighlight() {
		const cm = this.activeCm ?? this.getCmView();
		if (cm) clearCmHighlight(cm);
	}

	/**
	 * 清除指定文件的缓存音频
	 */
	static clearCache(): void {
		// 缓存清除逻辑（后续版本实现本地 IndexedDB 缓存）
	}
}
