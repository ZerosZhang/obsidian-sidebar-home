import {
	ItemView,
	MarkdownView,
	Menu,
	Notice,
	TFile,
	TFolder,
	WorkspaceLeaf,
} from 'obsidian';
import type SidebarHomePlugin from '../main';

export const VIEW_TYPE_SIDEBAR_HOME = 'sidebar-home';

export class SidebarHomeView extends ItemView {
	plugin: SidebarHomePlugin;
	private countCache: Map<string, number> = new Map();

	constructor(leaf: WorkspaceLeaf, plugin: SidebarHomePlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_SIDEBAR_HOME;
	}

	getDisplayText(): string {
		return '主页';
	}

	getIcon(): string {
		return 'home';
	}

	async onOpen() {
		this.render();
	}

	async onClose() {
		// 清理工作
	}

	onPaneMenu(menu: Menu, source: string): void {
		if (source === 'tab-header') {
			this.plugin.filterMenuItems(menu, 'tab-header');
		}
		super.onPaneMenu(menu, source);
	}

	render() {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass('sidebar-home-container');

		this.renderCreateNoteSection(container);
		this.renderQuickLinksSection(container);
		this.renderStatusCardsSection(container);
		this.renderCacheListSection(container);
		this.renderAudioControls(container);
	}

	// ========== 模块一：新建笔记 + 打开时光 ==========
	renderCreateNoteSection(container: HTMLElement) {
		const section = container.createDiv({ cls: 'sidebar-home-section sidebar-home-section--top' });
		const row = section.createDiv({ cls: 'sidebar-home-create-row' });

		// 新建笔记按钮
		const noteBtn = row.createEl('button', {
			cls: 'sidebar-home-create-btn sidebar-home-create-btn--green',
			text: '📝 新建笔记',
		});

		noteBtn.addEventListener('click', async () => {
			const originalText = noteBtn.textContent || '📝 新建笔记';
			noteBtn.setText('创建中…');
			noteBtn.disabled = true;
			try {
				await this.createDailyNote();
			} catch (e) {
				console.error('[SidebarHome] 创建笔记失败:', e);
				new Notice(`创建笔记失败: ${(e as Error).message}`);
			} finally {
				noteBtn.setText(originalText);
				noteBtn.disabled = false;
			}
		});

		// 打开时光按钮
		const timeBtn = row.createEl('button', {
			cls: 'sidebar-home-create-btn sidebar-home-create-btn--blue',
			text: '📅 打开时光',
		});

		timeBtn.addEventListener('click', async () => {
			await this.openTarget(this.plugin.settings.timePage);
		});
	}

	async createDailyNote() {
		const { cacheFolder } = this.plugin.settings;
		const now = new Date();
		const year = now.getFullYear();
		const month = String(now.getMonth() + 1).padStart(2, '0');
		const day = String(now.getDate()).padStart(2, '0');
		const hours = String(now.getHours()).padStart(2, '0');
		const minutes = String(now.getMinutes()).padStart(2, '0');
		const seconds = String(now.getSeconds()).padStart(2, '0');
		const title = `${year}年${month}月${day}日 ${hours}时${minutes}分${seconds}秒`;

		// 确保文件夹存在
		let folder = this.app.vault.getAbstractFileByPath(cacheFolder);
		if (!folder) {
			await this.app.vault.createFolder(cacheFolder);
		}

		const filePath = `${cacheFolder}/${title}.md`;
		let file = this.app.vault.getAbstractFileByPath(filePath);

		// 处理重名
		let finalPath = filePath;
		let counter = 1;
		while (file) {
			finalPath = `${cacheFolder}/${title} (${counter}).md`;
			file = this.app.vault.getAbstractFileByPath(finalPath);
			counter++;
		}

		// 创建空白文件
		const newFile = await this.app.vault.create(finalPath, '');

		// 在新标签页中以编辑模式打开
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({
			type: 'markdown',
			state: {
				file: newFile.path,
				mode: 'source',
			},
		});
	}

	// ========== 模块二：收藏夹 ==========
	renderQuickLinksSection(container: HTMLElement) {
		const section = container.createDiv({ cls: 'sidebar-home-section sidebar-home-section--grow' });
		section.createDiv({ cls: 'sidebar-home-section-title', text: '收藏夹' });

		if (this.plugin.settings.quickLinks.length === 0) {
			section.createDiv({
				cls: 'sidebar-home-empty',
				text: '暂无常用链接，请在设置中添加',
			});
			return;
		}

		const isSquare = this.plugin.settings.quickLinkStyle === 'square';
		const grid = section.createDiv({ cls: 'sidebar-home-quick-links-grid' });

		for (const link of this.plugin.settings.quickLinks) {
			const statusClass = this.getLinkStatusClass(link.targetPath);
			const styleClass = isSquare ? 'sidebar-home-quick-link--square' : '';
			const card = grid.createDiv({ cls: `sidebar-home-card sidebar-home-quick-link ${styleClass} ${statusClass}` });
			card.createSpan({ cls: 'sidebar-home-card-emoji', text: link.emoji });
			card.createSpan({ cls: 'sidebar-home-card-name', text: link.name });

			card.addEventListener('click', () => {
				this.openTarget(link.targetPath);
			});
		}
	}

	// ========== 模块三：待处理 ==========
	renderStatusCardsSection(container: HTMLElement) {
		const section = container.createDiv({ cls: 'sidebar-home-section sidebar-home-section--bottom' });
		section.createDiv({ cls: 'sidebar-home-section-title', text: '待处理' });
		const grid = section.createDiv({ cls: 'sidebar-home-status-grid' });

		const { todoPage, unfinishPage, clipPage, cacheFolder } = this.plugin.settings;

		// 待办
		this.createStatusCard(grid, '待办', '📋', 'sidebar-home-status--todo', async () => {
			return this.countBacklinks(todoPage);
		}, todoPage);

		// 未完成
		this.createStatusCard(grid, '未完成', '⏳', 'sidebar-home-status--unfinish', async () => {
			return this.countBacklinks(unfinishPage);
		}, unfinishPage);

		// 剪藏
		this.createStatusCard(grid, '剪藏', '📑', 'sidebar-home-status--clip', async () => {
			return await this.countH2Headers(clipPage);
		}, clipPage);

		// 缓存
		const cachePagePath = cacheFolder + '/' + this.extractPageName(cacheFolder);
		this.createStatusCard(grid, '缓存', '📦', 'sidebar-home-status--cache', async () => {
			return await this.countCacheFiles(cacheFolder);
		}, cachePagePath);
	}

	// ========== 模块四：临时缓存列表 ==========
	renderCacheListSection(container: HTMLElement) {
		const section = container.createDiv({ cls: 'sidebar-home-section sidebar-home-section--cache' });
		const { cacheFolder } = this.plugin.settings;

		const header = section.createDiv({ cls: 'sidebar-home-section-header' });
		header.createDiv({ cls: 'sidebar-home-section-title', text: '临时缓存' });

		const folder = this.app.vault.getAbstractFileByPath(cacheFolder);
		if (!(folder instanceof TFolder)) {
			section.createDiv({ cls: 'sidebar-home-empty', text: '暂无缓存文件夹' });
			return;
		}

		const pageName = this.extractPageName(cacheFolder) + '.md';
		const files = folder.children
			.filter((child): child is TFile =>
				child instanceof TFile && child.extension === 'md' && child.name !== pageName
			)
			.sort((a, b) => b.stat.mtime - a.stat.mtime);

		if (files.length === 0) {
			section.createDiv({ cls: 'sidebar-home-empty', text: '暂无缓存笔记' });
			return;
		}

		header.createSpan({ cls: 'sidebar-home-section-count', text: String(files.length) });

		const list = section.createDiv({ cls: 'sidebar-home-cache-list' });
		for (const file of files) {
			const item = list.createDiv({ cls: 'sidebar-home-cache-item' });
			item.createSpan({ cls: 'sidebar-home-cache-name', text: file.basename });
			item.title = file.basename;
			item.addEventListener('click', () => {
				this.openFileInReadingMode(file.path);
			});
		}
	}

	// ========== 模块五：语音播放控制 ==========
	renderAudioControls(container: HTMLElement) {
		const section = container.createDiv({ cls: 'sidebar-home-section tts-audio-section' });
		const card = section.createDiv({ cls: 'tts-audio-card' });
		const titleRow = card.createDiv({ cls: 'tts-title-row' });
		titleRow.createDiv({ cls: 'sidebar-home-section-title tts-card-title', text: '🔊 语音朗读' });
		const speedBtn = titleRow.createEl('button', { cls: 'tts-speed-chip' });

		const SPEED_PRESETS = [0.75, 1, 1.25, 1.5, 2];
		const speedLabel = (v: number) => `${v} ×`;
		const renderSpeed = () => {
			const v = this.plugin.settings.ttsSpeed;
			speedBtn.setText(speedLabel(v));
			speedBtn.title = `语速：${speedLabel(v)}（点击切换）`;
		};
		renderSpeed();

		speedBtn.addEventListener('click', () => {
			const cur = this.plugin.settings.ttsSpeed;
			let i = SPEED_PRESETS.findIndex(s => Math.abs(s - cur) < 0.001);
			const next = SPEED_PRESETS[(i + 1) % SPEED_PRESETS.length];
			this.plugin.ttsPlayer.setSpeed(next);
			speedBtn.setText(speedLabel(next));
			speedBtn.title = `语速：${speedLabel(next)}（点击切换）`;
			this.plugin.saveSettings();
		});

		const panel = card.createDiv({ cls: 'tts-audio-panel' });

		// 进度条 + 右侧百分比
		const progressRow = panel.createDiv({ cls: 'tts-progress-row' });
		const progressBar = progressRow.createDiv({ cls: 'tts-progress-bar' });
		const progressFill = progressBar.createDiv({ cls: 'tts-progress-fill' });
		const progressPct = progressRow.createSpan({ cls: 'tts-progress-pct', text: '0%' });

		// 控制按钮行：朗读（始终从头/选区/光标开始）+ 暂停/继续
		const btnRow = panel.createDiv({ cls: 'tts-btn-row' });

		const readBtn = btnRow.createEl('button', {
			cls: 'tts-btn tts-btn--start',
			text: '开始朗读',
		});

		const toggleBtn = btnRow.createEl('button', {
			cls: 'tts-btn tts-btn--toggle',
			text: '⏸ 暂停',
		});

		const player = this.plugin.ttsPlayer;
		console.log('[TTS-View] player=', player ? 'OK' : 'NULL');
		console.log('[TTS-View] player.state=', player?.getState());

		// 查找 Markdown 视图（避免 getActiveViewOfType 的类引用匹配问题）
		const getMarkdownView = (): { getValue: () => string; getSelection: () => string; getCursorOffset: () => number } | null => {
			// 先试 getActiveViewOfType
			let view = this.app.workspace.getActiveViewOfType(MarkdownView);
			console.log('[TTS-View] getActiveViewOfType(MarkdownView)=', view ? 'OK' : 'NULL');

			// 如果 null，遍历找到可见的 markdown leaf
			if (!view) {
				const leaves = this.app.workspace.getLeavesOfType('markdown');
				for (const leaf of leaves) {
					// 检查 leaf 是否在活跃分屏中且未隐藏
					const containerEl = (leaf as any).containerEl as HTMLElement | undefined;
					if (containerEl && containerEl.isConnected && containerEl.offsetParent !== null) {
						view = leaf.view as MarkdownView;
						console.log('[TTS-View] 找到可见 markdown:', (leaf as any).id);
						break;
					}
				}
				// 都不行就用第一个
				if (!view && leaves.length > 0) {
					view = leaves[0].view as MarkdownView;
				}
			}
			if (view && typeof view.editor?.getValue === 'function') {
				return {
					getValue: () => view!.editor.getValue(),
					getSelection: () => view!.editor.getSelection(),
					getCursorOffset: () => {
						const ed = view!.editor;
						try {
							return ed.posToOffset(ed.getCursor());
						} catch {
							return 0;
						}
					},
				};
			}
			return null;
		};

		const updateUI = () => {
			const state = player.getState();
			const pct = Math.round(player.getProgressPercent());

			progressFill.style.width = `${pct}%`;
			progressPct.setText(`${pct}%`);
			progressBar.classList.toggle('is-generating', state === 'generating');
			progressBar.classList.toggle('is-paused', state === 'paused');
			toggleBtn.classList.toggle('tts-btn--pause', state === 'playing');
			toggleBtn.classList.toggle('tts-btn--resume', state === 'paused');

			if (state === 'playing') {
				toggleBtn.setText('⏸ 暂停');
				toggleBtn.disabled = false;
			} else if (state === 'paused') {
				toggleBtn.setText('▶ 继续');
				toggleBtn.disabled = false;
			} else {
				toggleBtn.setText('⏸ 暂停');
				toggleBtn.disabled = true;
			}
		};

		player.onStateChange = (_state) => updateUI();
		player.onSentenceChange = (_index, _total) => updateUI();

		readBtn.addEventListener('click', async () => {
			const mdView = getMarkdownView();
			if (!mdView) {
				new Notice('请先打开一个笔记文件');
				return;
			}
			const sel = mdView.getSelection();
			const fullText = mdView.getValue();
			if (sel) {
				await player.playFromSelection(fullText, sel);
			} else {
				// 无选区时从光标所在句开始
				await player.playFullNote(fullText, mdView.getCursorOffset());
			}
		});

		toggleBtn.addEventListener('click', () => {
			const state = player.getState();
			if (state === 'playing') player.pause();
			else if (state === 'paused') player.resume();
		});

		updateUI();
	}

	createStatusCard(
		container: HTMLElement,
		name: string,
		emoji: string,
		colorClass: string,
		countFn: () => Promise<number>,
		targetPath: string
	) {
		const card = container.createDiv({ cls: `sidebar-home-card sidebar-home-status-card ${colorClass}` });
		card.createSpan({ cls: 'sidebar-home-status-emoji', text: emoji });
		card.createSpan({ cls: 'sidebar-home-status-name', text: name });
		const countEl = card.createSpan({ cls: 'sidebar-home-status-count', text: '...' });

		// 先显示缓存值（避免闪烁）
		const cached = this.countCache.get(name);
		if (cached !== undefined) {
			countEl.setText(` · ${cached}`);
		}

		// 异步获取数量并更新缓存
		countFn().then(count => {
			this.countCache.set(name, count);
			countEl.setText(` · ${count}`);
		}).catch(() => {
			countEl.setText(' · -');
		});

		card.addEventListener('click', () => {
			this.openTarget(targetPath);
		});
	}

	// ========== 辅助方法 ==========

	async countBacklinks(targetPath: string): Promise<number> {
		const pageName = this.extractPageName(targetPath);
		const candidates = [pageName, targetPath, targetPath + '.md'];
		const sourceSet = new Set<string>();
		const allFiles = this.app.vault.getMarkdownFiles();

		for (const file of allFiles) {
			if (file.name === pageName + '.md') continue;

			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache) continue;

			// 合并 links 和 embeds
			const allRefs = [
				...(cache.links || []),
				...(cache.embeds || []),
			];

			for (const ref of allRefs) {
				if (candidates.includes(ref.link)) {
					sourceSet.add(file.path);
					break;
				}
			}
		}

		return sourceSet.size;
	}

	async countH2Headers(pagePath: string): Promise<number> {
		const filePath = pagePath + '.md';
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) return 0;

		const content = await this.app.vault.read(file);
		const matches = content.match(/^##\s+/gm);
		return matches ? matches.length : 0;
	}

	async countCacheFiles(folderPath: string): Promise<number> {
		const folder = this.app.vault.getAbstractFileByPath(folderPath);
		if (!(folder instanceof TFolder)) return 0;

		const pageName = this.extractPageName(folderPath) + '.md';
		let count = 0;
		for (const child of folder.children) {
			if (child instanceof TFile && child.extension === 'md' && child.name !== pageName) {
				count++;
			}
		}
		return count;
	}

	extractPageName(filePath: string): string {
		// 从路径中提取页面名称，如 "任务/待办" -> "待办"
		const parts = filePath.split('/');
		return parts[parts.length - 1];
	}

	getLinkStatusClass(targetPath: string): string {
		if (!targetPath) return 'sidebar-home-link--missing';

		// 1. 尝试作为文件
		let file = this.app.vault.getAbstractFileByPath(targetPath);
		if (!file && !targetPath.endsWith('.md')) {
			file = this.app.vault.getAbstractFileByPath(targetPath + '.md');
		}
		if (file instanceof TFile) {
			return 'sidebar-home-link--file';
		}

		// 2. 尝试作为文件夹
		const folder = this.app.vault.getAbstractFileByPath(targetPath);
		if (folder instanceof TFolder) {
			return 'sidebar-home-link--folder';
		}

		// 3. 不存在
		return 'sidebar-home-link--missing';
	}

	async openFileInReadingMode(filePath: string) {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) return;

		if (this.plugin.settings.reuseExistingTab) {
			// 查找主区域中已打开该文件的标签页
			const leaves = this.app.workspace.getLeavesOfType('markdown');
			for (const leaf of leaves) {
				const view = leaf.view as any;
				if (view.file?.path === filePath && leaf.getRoot() === this.app.workspace.rootSplit) {
					this.app.workspace.revealLeaf(leaf);
					this.app.workspace.setActiveLeaf(leaf, { focus: true });
					return;
				}
			}
		}

		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.openFile(file);

		const view = leaf.view;
		if (view && (view as any).setState) {
			try {
				await (view as any).setState({ mode: 'preview' }, { history: false });
			} catch (e) {
				// ignore
			}
		}
	}

	async openTarget(targetPath: string) {
		if (!targetPath) return;

		// 1. 尝试直接作为文件打开（可能带 .md 后缀）
		let file = this.app.vault.getAbstractFileByPath(targetPath);
		if (!file && !targetPath.endsWith('.md')) {
			file = this.app.vault.getAbstractFileByPath(targetPath + '.md');
		}

		if (file instanceof TFile) {
			await this.openFileInReadingMode(file.path);
			return;
		}

		// 2. 尝试作为文件夹处理
		const folder = this.app.vault.getAbstractFileByPath(targetPath);
		if (folder instanceof TFolder) {
			const folderName = targetPath.split('/').pop() || targetPath;
			const sameNameFile = this.app.vault.getAbstractFileByPath(`${targetPath}/${folderName}.md`);

			if (sameNameFile instanceof TFile) {
				await this.openFileInReadingMode(sameNameFile.path);
			} else {
				this.openInSystemExplorer(targetPath);
			}
			return;
		}

		// 3. 都不存在，提示
		new Notice(`路径不存在: ${targetPath}`);
	}

	openInSystemExplorer(folderPath: string) {
		try {
			const { shell } = require('electron');
			const fullPath = (this.app.vault.adapter as any).getFullPath(folderPath);
			shell.openPath(fullPath);
		} catch (e) {
			console.error('[SidebarHome] 打开文件资源管理器失败:', e);
			new Notice('无法打开文件资源管理器');
		}
	}
}
