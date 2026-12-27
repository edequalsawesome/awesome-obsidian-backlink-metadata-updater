import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { load, JSON_SCHEMA } from 'js-yaml';

const require = createRequire(import.meta.url);
class TFile {
    constructor(path) {
        this.path = path;
        this.extension = path.split('.').pop();
        this.basename = path.split('/').pop().replace(/\.[^.]+$/, '');
        this.stat = { ctime: new Date('2026-01-01').getTime() };
    }
}
class Plugin {
    registerEvent() {}
    register() {}
    addCommand(command) { (this.commands ||= []).push(command); }
    addSettingTab(tab) { this.settingTab = tab; }
    async loadData() { return this.saved; }
    async saveData(data) { this.saved = data; }
}
// Minimal host controls for exercising the real settings callbacks without a vault.
let focused;
const ownerDocument = { body: {}, get activeElement() { return focused; } };
class Element {
    constructor(tag = 'div', cls = '') { this.tag = tag; this.cls = cls; this.children = []; this.dataset = {}; this.attrs = {}; this.ownerDocument = ownerDocument; }
    createEl(tag, opts = {}) { const el = new Element(tag, opts.cls); el.textContent = opts.text; el.parentElement = this; this.children.push(el); return el; }
    createDiv(cls) { return this.createEl('div', { cls }); }
    addClass(cls) { this.cls += ' ' + cls; }
    setAttribute(name, value) { this.attrs[name] = value; }
    contains(el) { return el === this || this.children.some(child => child.contains(el)); }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    matches(selector) { return selector.split(/,\s*/).some(part => part.startsWith('.') ? this.cls?.split(' ').includes(part.slice(1)) : part === '[data-control=target-type]' ? this.dataset.control === 'target-type' : this.tag === part); }
    empty() { for (const child of this.children) child.remove(); }
    remove() { if (this.contains(focused)) focused = this.ownerDocument.body; this.parentElement.children = this.parentElement.children.filter(el => el !== this); this.parentElement = null; }
    set disabled(value) { this._disabled = value; if (value && focused === this) focused = this.ownerDocument.body; }
    get disabled() { return this._disabled || false; }
    focus() { if (!this.disabled) focused = this; }
    querySelectorAll(selector) {
        const matches = el => el.matches(selector);
        return this.children.flatMap(el => [...(matches(el) ? [el] : []), ...el.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
class Control {
    constructor(parent, tag = 'input') { this.el = parent.createEl(tag); this.inputEl = this.selectEl = this.buttonEl = this.el; }
    setValue(value) { this.el.value = value; return this; }
    setPlaceholder() { return this; }
    addOption() { return this; }
    setClass(cls) { this.el.addClass(cls); return this; }
    setButtonText(text) { this.el.textContent = text; return this; }
    onChange(callback) { this.el.change = callback; return this; }
    onClick(callback) { this.el.onclick = callback; return this; }
}
class Setting {
    constructor(parent) { this.row = parent.createDiv('setting'); }
    setName(name) { this.row.name = name; return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addText(callback) { callback(new Control(this.row)); return this; }
    addToggle(callback) { callback(new Control(this.row)); return this; }
    addDropdown(callback) { callback(new Control(this.row, 'select')); return this; }
    addButton(callback) { callback(new Control(this.row, 'button')); return this; }
}
const notices = [];
let openedModal;
const obsidian = {
    TFile, Plugin, PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
    Modal: class { constructor() { this.contentEl = new Element(); } open() { openedModal = this; this.onOpen(); } close() { this.onClose(); } }, FuzzySuggestModal: class { constructor() { this.contentEl = new Element(); } open() { openedModal = this; this.onOpen(); } close() { this.onClose(); } }, Notice: class { constructor(message) { notices.push(message); } }, Setting, ButtonComponent: class extends Control { constructor(parent) { super(parent, 'button'); } },
    moment: require('moment'),
    getFrontMatterInfo: text => ({ contentStart: text.startsWith('---\n') ? text.indexOf('\n---', 4) + 4 : 0, exists: text.startsWith('---\n'), frontmatter: text.split('---')[1] }),
    parseYaml: yaml => load(yaml, { schema: JSON_SCHEMA }),
    getAllTags: cache => [...(cache.tags || []).map(t => t.tag), ...(Array.isArray(cache.frontmatter?.tags) ? cache.frontmatter.tags : (cache.frontmatter?.tags || '').split(/[ ,]+/)).filter(Boolean).map(t => '#' + t.replace(/^#/, ''))],
    getLinkpath: link => link.split('#')[0],
};
const bundled = await build({
    stdin: { contents: `export { default as Plugin } from './main'; export { BacklinkProcessor } from './src/processor/backlink-processor'; export { RuleEngine } from './src/engine/rule-engine'; export { DateExtractor } from './src/utils/date-extractor'; export { DEFAULT_SETTINGS } from './src/types';`, resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['obsidian'],
});
const module = { exports: {} };
runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'obsidian' ? obsidian : require(name), console: { ...console, error: () => {} }, setTimeout, clearTimeout, Date });
const { BacklinkProcessor, RuleEngine, DateExtractor, DEFAULT_SETTINGS } = module.exports;
const options = { ...DEFAULT_SETTINGS.options, preserveHistory: false };
const rule = { id: 'test', name: 'Test', enabled: true, sourcePattern: 'Sources/*', targetFolder: 'Targets', updateField: 'references', valueType: 'append_unique_link', priority: 1 };
function vault() {
    const source = new TFile('Sources/2026-10-07.md');
    const target = new TFile('Targets/note.md');
    const files = new Map([[source.path, source], [target.path, target]]);
    const caches = new Map([[source.path, { links: [{ link: target.path }], frontmatter: {} }], [target.path, { frontmatter: {} }]]);
    const app = {
        vault: { getAbstractFileByPath: p => files.get(p), getMarkdownFiles: () => [...files.values()] },
        metadataCache: { getFileCache: f => caches.get(f.path), getFirstLinkpathDest: p => files.get(p), resolvedLinks: {} },
        fileManager: { processFrontMatter: async (f, callback) => callback(caches.get(f.path).frontmatter) },
    };
    const engine = new RuleEngine(app);
    const date = new DateExtractor(app);
    const processor = new BacklinkProcessor(app, date, engine);
    return { source, target, files, caches, app, engine, date, processor };
}

test('configured dates are compared chronologically, including date/title values', async () => {
    const { source, target, caches, date, processor } = vault();
    date.setDateFormat('DD/MM/YYYY');
    caches.get(target.path).frontmatter.lastSeen = '30/09/2026';
    const dateOptions = { ...options, dateFormat: 'DD/MM/YYYY' };
    await processor.processFile(source, [{ ...rule, updateField: 'lastSeen', valueType: 'date' }], dateOptions);
    assert.equal(caches.get(target.path).frontmatter.lastSeen, '07/10/2026');
    caches.get(target.path).frontmatter.lastSeen = { date: '30/09/2026', title: 'Old' };
    await processor.processFile(source, [{ ...rule, updateField: 'lastSeen', valueType: 'date_and_title' }], dateOptions);
    assert.equal(caches.get(target.path).frontmatter.lastSeen.date, '07/10/2026');
});

test('scalar history is preserved and repeated processing does not duplicate history', async () => {
    const { source, target, caches, processor } = vault();
    caches.get(target.path).frontmatter.referencesHistory = 'legacy entry';
    await processor.processFile(source, [rule], { ...options, preserveHistory: true });
    await processor.processFile(source, [rule], { ...options, preserveHistory: true });
    assert.equal(caches.get(target.path).frontmatter.referencesHistory.length, 2);
    assert.equal(caches.get(target.path).frontmatter.referencesHistory[0], 'legacy entry');
});

test('validation checks each rule and rejects reserved metadata keys', () => {
    const { engine } = vault();
    for (const invalid of [{ updateField: '' }, { updateField: '__proto__' }, { updateField: 'constructor' }, { priority: NaN }, { valueType: 'custom' }]) {
        assert.equal(engine.validateRuleSet([{ ...rule, ...invalid }]).isValid, false);
    }
});

test('removed links tolerate nulls and remove date/title objects with provenance', async () => {
    const { source, target, caches, processor } = vault();
    const fm = caches.get(target.path).frontmatter;
    caches.get(source.path).links = [];
    fm.references = [null, `[[${source.path}]]`, 'keep'];
    await processor.cleanupRemovedLinks(source, [target.path], [rule], { ...options, updateOnDelete: true });
    assert.equal(JSON.stringify(fm.references), '[null,"keep"]');
    fm.references = { date: '2026-10-07', source: `[[${source.path}]]` };
    await processor.cleanupRemovedLinks(source, [target.path], [{ ...rule, valueType: 'date_and_title' }], { ...options, updateOnDelete: true });
    assert.equal(fm.references, undefined);
});

test('target tags accept Obsidian frontmatter tag representations', () => {
    const { source, target, caches, engine } = vault();
    for (const tags of ['movie, book', '#movie', ['#movie', 'book']]) {
        caches.get(target.path).frontmatter.tags = tags;
        assert.equal(engine.findApplicableRules(source, target, [{ ...rule, targetFolder: undefined, targetTag: '#movie' }]).length, 1);
    }
});

test('frontmatter write failures reach the command caller', async () => {
    const { source, app, processor } = vault();
    app.fileManager.processFrontMatter = async () => { throw new Error('read-only vault'); };
    await assert.rejects(processor.processFile(source, [rule], options), /read-only vault/);
});

test('automatic updates use indexed metadata and clean removed links', async () => {
    const { source, target, caches, app } = vault();
    const handlers = new Map();
    let ready;
    app.metadataCache.on = (event, callback) => { handlers.set('metadata:' + event, callback); };
    app.vault.on = (event, callback) => { handlers.set('vault:' + event, callback); };
    app.workspace = { onLayoutReady: callback => { ready = callback; } };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    plugin.saved = { rules: [rule], options: { ...options, updateOnDelete: true, debounceMs: 1 } };
    await plugin.onload();
    caches.get(source.path).links = [];
    ready();
    caches.get(source.path).links = [{ link: target.path }];
    assert.equal(handlers.has('metadata:changed'), true);
    // The first indexed edit adds a new reference; a later edit removes it.
    await handlers.get('metadata:changed')(source);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(caches.get(target.path).frontmatter.references[0], `[[${source.path}]]`);
    caches.get(source.path).links = [];
    await plugin.handleFileModify(source);
    assert.equal(caches.get(target.path).frontmatter.references, undefined);
    plugin.onunload();
});

test('question-mark globs and rule-set validation use the same matcher', () => {
    const { engine } = vault();
    assert.equal(engine.matchesSourcePattern({ ...rule, sourcePattern: 'Sources/202?-10-07.md' }, new TFile('Sources/2026-10-07.md')), true);
});

test('reciprocal append rules settle after indexed generated writes', async () => {
    const { source, target, caches, app } = vault();
    app.metadataCache.on = app.vault.on = () => {};
    let ready;
    app.workspace = { onLayoutReady: callback => { ready = callback; } };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    const broadRule = { ...rule, sourcePattern: '**', targetFolder: undefined, valueType: 'append_link' };
    plugin.saved = { rules: [broadRule], options: { ...options, preserveHistory: true, debounceMs: 1 } };
    await plugin.onload();
    caches.get(source.path).links = [];
    ready();
    caches.get(source.path).links = [{ link: target.path }];
    let writes = 0;
    app.fileManager.processFrontMatter = async (file, callback) => {
        assert.ok(++writes <= 4, 'generated writes must settle');
        const cache = caches.get(file.path);
        callback(cache.frontmatter);
        cache.frontmatterLinks = cache.frontmatter.references.map(link => ({ link: link.slice(2, -2), key: 'references.0' }));
        await plugin.handleFileModify(file);
    };
    await plugin.handleFileModify(source);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(writes, 1);
    assert.equal(caches.get(target.path).frontmatter.references.length, 1);
    assert.equal(caches.get(source.path).frontmatter.references, undefined);
    plugin.onunload();
});

test('a running timer cannot erase a newer timer and unload cancels the newer work', async () => {
    const { source, processor } = vault();
    let release, started;
    const began = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    let calls = 0;
    processor.processFile = async () => { calls++; started(); await blocked; };
    processor.scheduleProcessing(source, [rule], { ...options, debounceMs: 1 });
    await began;
    processor.scheduleProcessing(source, [rule], { ...options, debounceMs: 50 });
    release();
    await Promise.resolve();
    assert.equal(processor.processingQueue.size, 1);
    processor.cancelAllProcessing();
    await new Promise(resolve => setTimeout(resolve, 65));
    assert.equal(calls, 1);
});

test('unload stops remaining targets after an in-flight write', async () => {
    const { source, target, files, caches, app, processor } = vault();
    const other = new TFile('Targets/other.md');
    files.set(other.path, other);
    caches.set(other.path, { frontmatter: {} });
    caches.get(source.path).links.push({ link: other.path });
    let writes = 0;
    app.fileManager.processFrontMatter = async (file, callback) => {
        writes++;
        callback(caches.get(file.path).frontmatter);
        processor.cancelAllProcessing();
    };
    await processor.processFile(source, [rule], options);
    assert.equal(writes, 1);
    assert.equal(caches.get(target.path).frontmatter.references.length, 1);
    assert.equal(caches.get(other.path).frontmatter.references, undefined);
});

test('source deletion and renaming remove the old source reference', async () => {
    const { source, target, files, caches, app } = vault();
    app.metadataCache.on = app.vault.on = () => {};
    let ready;
    app.workspace = { onLayoutReady: callback => { ready = callback; } };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    plugin.saved = { rules: [rule], options: { ...options, updateOnDelete: true, debounceMs: 1 } };
    await plugin.onload();
    ready();
    const fm = caches.get(target.path).frontmatter;
    fm.references = [`[[${source.path}]]`];
    files.delete(source.path);
    await plugin.handleFileDelete(source);
    assert.equal(fm.references, undefined);
    files.set(source.path, source);
    plugin.cacheSource(source);
    fm.references = [`[[${source.path}]]`];
    const oldPath = source.path;
    files.delete(oldPath);
    source.path = 'Sources/renamed.md';
    files.set(source.path, source);
    caches.set(source.path, caches.get(oldPath));
    await plugin.handleFileRename(source, oldPath);
    assert.equal(fm.references, undefined);
    plugin.onunload();
});

test('link subpaths resolve to their note and attachments are never mutated', async () => {
    const { source, target, files, caches, processor } = vault();
    const image = new TFile('Targets/image.png');
    files.set(image.path, image);
    caches.set(image.path, { frontmatter: {} });
    caches.get(source.path).links = [{ link: target.path + '#Heading' }, { link: image.path }];
    await processor.processFile(source, [rule], options);
    assert.equal(caches.get(target.path).frontmatter.references.length, 1);
    assert.equal(caches.get(image.path).frontmatter.references, undefined);
});


test('Cancel isolates drafts; target switching keeps focus and a connected announcement', async () => {
    const { app } = vault();
    app.workspace = { onLayoutReady: () => {} };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    plugin.saved = { rules: [rule], options };
    await plugin.onload();
    const tab = plugin.settingTab;
    tab.containerEl = new Element();
    tab.display();
    let row = tab.containerEl.querySelector('.rule-container');
    row.querySelector('button').onclick();
    const editor = row.querySelector('.rule-editor');
    editor.children.find(el => el.name === 'Update Field').querySelector('input').change('draftField');
    assert.equal(plugin.settings.rules[0].updateField, 'references');
    const type = editor.querySelector('[data-control=target-type]');
    type.change('tag');
    assert.equal(focused, row.querySelector('[data-control=target-type]'));
    assert.equal(row.querySelector('.sr-live-region').textContent, 'Target type changed to tag.');
    row.querySelector('.rule-editor').querySelectorAll('button').find(el => el.textContent === 'Cancel').onclick();
    assert.equal(row.querySelector('.rule-editor'), null);
    assert.equal(focused, row.querySelector('button'));
    assert.equal(plugin.settings.rules[0].updateField, 'references');
    row.querySelector('button').onclick();
    row.querySelector('.rule-editor').children.find(el => el.name === 'Update Field').querySelector('input').change('savedField');
    await row.querySelector('.rule-editor').querySelectorAll('button').find(el => el.textContent === 'Save').onclick();
    assert.equal(plugin.settings.rules[0].updateField, 'savedField');
    row = tab.containerEl.querySelector('.rule-container');
    assert.equal(focused, row.querySelector('button'));
});

test('same-source date/title corrections refresh while other-source ties stay stable', async () => {
    const { source, target, caches, processor } = vault();
    const dateRule = { ...rule, valueType: 'date_and_title' };
    await processor.processFile(source, [dateRule], options);
    caches.get(source.path).frontmatter.title = 'Corrected title';
    await processor.processFile(source, [dateRule], options);
    assert.equal(caches.get(target.path).frontmatter.references.title, 'Corrected title');
    caches.get(target.path).frontmatter.references = { date: '2026-10-07', title: 'Other source', source: '[[other.md]]' };
    await processor.processFile(source, [dateRule], options);
    assert.equal(caches.get(target.path).frontmatter.references.title, 'Other source');
});

test('cleanup waits for older writes and removes their stale reference', async () => {
    const { source, target, caches, app, processor } = vault();
    let started, release;
    const began = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    let first = true;
    app.fileManager.processFrontMatter = async (file, callback) => {
        if (first) { first = false; started(); await blocked; }
        callback(caches.get(file.path).frontmatter);
    };
    const processing = processor.processFile(source, [rule], options);
    await began;
    caches.get(source.path).links = [];
    const cleaning = processor.cleanupRemovedLinks(source, [target.path], [rule], { ...options, updateOnDelete: true });
    release();
    await Promise.all([processing, cleaning]);
    assert.equal(caches.get(target.path).frontmatter.references, undefined);
});

test('failed scheduled processing retries on a later indexed event', async () => {
    const { source, target, caches, app } = vault();
    app.metadataCache.on = app.vault.on = () => {};
    let ready;
    app.workspace = { onLayoutReady: callback => { ready = callback; } };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    plugin.saved = { rules: [rule], options: { ...options, debounceMs: 1 } };
    await plugin.onload();
    caches.get(source.path).links = [];
    ready();
    caches.get(source.path).links = [{ link: target.path }];
    app.fileManager.processFrontMatter = async () => { throw new Error('temporary write failure'); };
    await plugin.handleFileModify(source);
    // Repeat before failure to verify equivalent events keep the scheduled identity.
    await plugin.handleFileModify(source);
    await new Promise(resolve => setTimeout(resolve, 15));
    app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
    await plugin.handleFileModify(source);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(caches.get(target.path).frontmatter.references[0], `[[${source.path}]]`);
    plugin.onunload();
});

test('enabling a rule seeds cleanup baselines and extension renames clean the old identity', async () => {
    const { source, target, caches, app } = vault();
    app.metadataCache.on = app.vault.on = () => {};
    let ready;
    app.workspace = { onLayoutReady: callback => { ready = callback; } };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    plugin.saved = { rules: [{ ...rule, enabled: false }], options: { ...options, updateOnDelete: true } };
    await plugin.onload();
    ready();
    plugin.settings.rules[0].enabled = true;
    await plugin.saveSettings();
    await plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
    caches.get(source.path).links = [];
    await plugin.handleFileModify(source);
    assert.equal(caches.get(target.path).frontmatter.references, undefined);
    caches.get(source.path).links = [{ link: target.path }];
    plugin.cacheSource(source);
    await plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
    const oldPath = source.path;
    source.path = 'Sources/2026-10-07.txt';
    source.extension = 'txt';
    await plugin.handleFileRename(source, oldPath);
    assert.equal(caches.get(target.path).frontmatter.references, undefined);
    assert.equal(plugin.fileContentCache.has(oldPath), false);
    plugin.onunload();
});

test('legacy ISO dates and unknown existing dates survive a format change', async () => {
    const { source, target, caches, date, processor } = vault();
    date.setDateFormat('DD/MM/YYYY');
    caches.get(source.path).frontmatter.date = '2026-09-30';
    const changedOptions = { ...options, dateFormat: 'DD/MM/YYYY' };
    const dateRule = { ...rule, valueType: 'date' };
    for (const existing of ['2026-10-07', 'unrecognized legacy date']) {
        caches.get(target.path).frontmatter.references = existing;
        await processor.processFile(source, [dateRule], changedOptions);
        assert.equal(caches.get(target.path).frontmatter.references, existing);
    }
});

test('saving one rule retains other drafts and failed persistence rolls back the active rule', async () => {
    const { app } = vault();
    app.workspace = { onLayoutReady: () => {} };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    plugin.saved = { rules: [rule, { ...rule, id: 'second', name: 'Second' }], options };
    await plugin.onload();
    const tab = plugin.settingTab;
    tab.containerEl = new Element();
    tab.display();
    let rows = tab.containerEl.querySelectorAll('.rule-container');
    rows.forEach(row => row.querySelector('button').onclick());
    const field = row => row.querySelector('.rule-editor').children.find(el => el.name === 'Update Field').querySelector('input');
    const save = row => row.querySelector('.rule-editor').querySelectorAll('button').find(el => el.textContent === 'Save');
    field(rows[0]).change('firstSaved');
    field(rows[1]).change('secondDraft');
    await save(rows[0]).onclick();
    rows = tab.containerEl.querySelectorAll('.rule-container');
    assert.equal(field(rows[1]).value, 'secondDraft');
    plugin.saveData = async () => { throw new Error('settings read-only'); };
    await save(rows[1]).onclick();
    assert.equal(plugin.settings.rules[1].updateField, 'references');
    assert.equal(save(rows[1]).disabled, false);
    rows[1].querySelector('.rule-editor').querySelectorAll('button').find(el => el.textContent === 'Cancel').onclick();
    assert.equal(plugin.settings.rules[1].updateField, 'references');
});

test('three-note replacement cycles exclude generated links while later user edits still process', async () => {
    const { source, target, files, caches, app } = vault();
    const third = new TFile('Targets/third.md');
    files.set(third.path, third);
    caches.set(third.path, { links: [{ link: source.path }], frontmatter: {} });
    caches.get(target.path).links = [{ link: third.path }];
    app.metadataCache.on = app.vault.on = () => {};
    let ready;
    app.workspace = { onLayoutReady: callback => { ready = callback; } };
    const plugin = new module.exports.Plugin();
    plugin.app = app;
    const broadRule = { ...rule, sourcePattern: '**', targetFolder: undefined, updateField: 'title', valueType: 'replace_link' };
    plugin.saved = { rules: [broadRule], options: { ...options, preserveHistory: true, debounceMs: 1 } };
    await plugin.onload();
    caches.get(source.path).links = [];
    ready();
    caches.get(source.path).links = [{ link: target.path }];
    let writes = 0;
    app.fileManager.processFrontMatter = async (file, callback) => {
        assert.ok(++writes < 8, 'replacement cycles must settle');
        const cache = caches.get(file.path);
        callback(cache.frontmatter);
        cache.frontmatterLinks = [{ key: 'title', link: cache.frontmatter.title.slice(2, -2) },
            ...cache.frontmatter.titleHistory.map(entry => ({ key: 'titleHistory.0.value', link: entry.value.slice(2, -2) }))];
        await plugin.handleFileModify(file);
    };
    await plugin.handleFileModify(source);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(writes, 1);
    caches.get(source.path).links = [{ link: third.path }];
    await plugin.handleFileModify(source);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(writes, 2);
    assert.equal(caches.get(third.path).frontmatter.title, `[[${source.path}]]`);
    plugin.onunload();
});

async function loadedPlugin(state, extra = {}) {
    state.app.metadataCache.on = state.app.vault.on = () => {};
    let ready;
    state.app.workspace = { onLayoutReady: callback => { ready = callback; } };
    const plugin = new module.exports.Plugin();
    plugin.app = state.app;
    plugin.saved = { rules: [rule], options: { ...options, updateOnDelete: true, debounceMs: 1, ...extra } };
    await plugin.onload();
    ready();
    return plugin;
}
const waitForTimers = () => new Promise(resolve => setTimeout(resolve, 15));
const editorField = row => row.querySelector('.rule-editor').children.find(el => el.name === 'Update Field').querySelector('input');
const editorButton = (row, name) => row.querySelector('.rule-editor').querySelectorAll('button').find(el => el.textContent === name);
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

test('overlapping failed removals retain targets independently and skip re-added links', async () => {
    const state = vault();
    const { source, target, files, caches, app } = state;
    const other = new TFile('Targets/other.md');
    files.set(other.path, other);
    caches.set(other.path, { frontmatter: {} });
    caches.get(source.path).links.push({ link: other.path });
    const plugin = await loadedPlugin(state);
    caches.get(other.path).frontmatter.references = [`[[${source.path}]]`];
    const blocked = deferred();
    app.fileManager.processFrontMatter = async () => blocked.promise;
    caches.get(source.path).links = [{ link: target.path }];
    const first = plugin.handleFileModify(source);
    await Promise.resolve();
    caches.get(source.path).links.push({ link: 'Targets/new.md' });
    const second = plugin.handleFileModify(source);
    blocked.reject(new Error('temporary failure'));
    await Promise.all([first, second]);
    assert.equal(plugin.pendingCleanup.size, 1);
    app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
    await plugin.handleFileModify(source);
    assert.equal(caches.get(other.path).frontmatter.references, undefined);
    assert.equal(plugin.pendingCleanup.size, 0);
    // A failed removal followed by re-adding the link must retain its reference.
    plugin.cacheSource(source);
    caches.get(target.path).frontmatter.references = [`[[${source.path}]]`];
    caches.get(source.path).links = [];
    app.fileManager.processFrontMatter = async () => { throw new Error('temporary failure'); };
    await plugin.handleFileModify(source);
    caches.get(source.path).links = [{ link: target.path }];
    app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
    await plugin.handleFileModify(source);
    assert.equal(caches.get(target.path).frontmatter.references[0], `[[${source.path}]]`);
    plugin.onunload();
});

test('deleted and renamed identities retain failed cleanup with bounded explicit or indexed retries', async () => {
    for (const rename of [false, true]) {
        const state = vault();
        const { source, target, files, caches, app } = state;
        const plugin = await loadedPlugin(state);
        const oldPath = source.path;
        caches.get(target.path).frontmatter.references = [`[[${oldPath}]]`];
        let attempts = 0;
        app.fileManager.processFrontMatter = async () => { attempts++; throw new Error('read-only'); };
        files.delete(oldPath);
        if (rename) {
            source.path = 'Sources/renamed.md';
            files.set(source.path, source);
            caches.set(source.path, caches.get(oldPath));
            await plugin.handleFileRename(source, oldPath);
        } else await plugin.handleFileDelete(source);
        await waitForTimers();
        const before = attempts;
        await waitForTimers();
        assert.equal(attempts, before, 'no automatic retry loop');
        assert.equal(plugin.pendingCleanup.size, 1);
        assert.ok(notices.some(message => message.includes(oldPath) && message.includes('Retry pending backlink cleanup')));
        source.path = 'Sources/mutated-again.md';
        app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
        if (rename) await plugin.handleFileModify(target);
        else await plugin.commands.find(command => command.id === 'retry-pending-backlink-cleanup').callback();
        assert.equal(caches.get(target.path).frontmatter.references, undefined);
        assert.equal(plugin.pendingCleanup.size, 0);
        plugin.onunload();
        await plugin.commands.find(command => command.id === 'retry-pending-backlink-cleanup').callback();
    }
});

test('failed rename timer invalidates its captured snapshot and retries on indexing', async () => {
    const state = vault();
    const { source, target, files, caches, app } = state;
    const plugin = await loadedPlugin(state);
    const oldPath = source.path;
    files.delete(oldPath);
    source.path = 'Sources/renamed.md';
    files.set(source.path, source);
    caches.set(source.path, caches.get(oldPath));
    caches.get(target.path).frontmatter.references = [`[[${oldPath}]]`];
    let writes = 0;
    app.fileManager.processFrontMatter = async (file, callback) => {
        if (++writes > 1) throw new Error('temporary failure');
        callback(caches.get(file.path).frontmatter);
    };
    await plugin.handleFileRename(source, oldPath);
    assert.equal(caches.get(target.path).frontmatter.references, undefined);
    assert.equal(plugin.pendingCleanup.size, 0);
    await waitForTimers();
    assert.equal(plugin.fileContentCache.get(source.path).signature, '');
    assert.ok(notices.some(message => message.includes(`Backlink update failed for ${source.path}`) && message.includes('retry')));
    app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
    await plugin.handleFileModify(source);
    await waitForTimers();
    assert.equal(caches.get(target.path).frontmatter.references[0], `[[${source.path}]]`);
    plugin.onunload();
});

test('pending Save preserves newer edits, replacement drafts, and guards concurrent clicks', async () => {
    for (const reopen of [false, true]) {
        const plugin = await loadedPlugin(vault());
        const tab = plugin.settingTab;
        tab.containerEl = new Element();
        tab.display();
        let row = tab.containerEl.querySelector('.rule-container');
        row.querySelector('button').onclick();
        editorField(row).change('savedField');
        const pending = deferred();
        let saves = 0;
        plugin.saveData = async () => { saves++; await pending.promise; };
        const button = editorButton(row, 'Save');
        const saving = button.onclick();
        await button.onclick();
        assert.equal(saves, 1);
        if (reopen) {
            editorButton(row, 'Cancel').onclick();
            row.querySelector('button').onclick();
        }
        editorField(row).change('newerDraft');
        pending.resolve();
        await saving;
        assert.equal(plugin.settings.rules[0].updateField, 'savedField');
        tab.display();
        row = tab.containerEl.querySelector('.rule-container');
        assert.equal(editorField(row).value, 'newerDraft');
        plugin.onunload();
    }
});

test('failed Save restores lost button focus without stealing moved focus', async () => {
    for (const moveFocus of [false, true]) {
        const plugin = await loadedPlugin(vault());
        const tab = plugin.settingTab;
        tab.containerEl = new Element();
        tab.display();
        const row = tab.containerEl.querySelector('.rule-container');
        row.querySelector('button').onclick();
        const save = editorButton(row, 'Save');
        const pending = deferred();
        plugin.saveData = async () => pending.promise;
        save.focus();
        const saving = save.onclick();
        assert.equal(focused, ownerDocument.body);
        const input = editorField(row);
        if (moveFocus) input.focus();
        pending.reject(new Error('read-only'));
        await saving;
        assert.equal(focused, moveFocus ? input : save);
        assert.equal(save.disabled, false);
        plugin.onunload();
    }
});

test('unload abandons pending cleanup without starting more target writes or notices', async () => {
    const state = vault();
    const { source, target, files, caches, app } = state;
    const other = new TFile('Targets/other.md');
    files.set(other.path, other);
    caches.set(other.path, { frontmatter: { references: [`[[${source.path}]]`] } });
    caches.get(source.path).links.push({ link: other.path });
    const plugin = await loadedPlugin(state);
    const blocked = deferred();
    let writes = 0;
    app.fileManager.processFrontMatter = async () => { writes++; await blocked.promise; };
    caches.get(source.path).links = [];
    const cleaning = plugin.handleFileModify(source);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(writes, 1);
    const noticeCount = notices.length;
    plugin.onunload();
    blocked.reject(new Error('unloaded'));
    await cleaning;
    await plugin.handleFileModify(target);
    await plugin.handleFileDelete(source);
    await plugin.retryCleanup();
    assert.equal(writes, 1);
    assert.equal(notices.length, noticeCount);
    assert.equal(plugin.pendingCleanup.size, 0);
});


test('disabled cleanup retains pending work through indexed and explicit retries', async () => {
    const state = vault();
    const { source, target, caches, app } = state;
    const plugin = await loadedPlugin(state);
    caches.get(target.path).frontmatter.references = [`[[${source.path}]]`];
    caches.get(source.path).links = [];
    app.fileManager.processFrontMatter = async () => { throw new Error('read-only'); };
    await plugin.handleFileModify(source);
    plugin.settings.options.updateOnDelete = false;
    await plugin.handleFileModify(target);
    await plugin.retryCleanup();
    assert.equal(plugin.pendingCleanup.size, 1);
    plugin.settings.options.updateOnDelete = true;
    app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
    await plugin.retryCleanup();
    assert.equal(plugin.pendingCleanup.size, 0);
    assert.equal(caches.get(target.path).frontmatter.references, undefined);
    plugin.onunload();
});

test('failed deletion and rename cleanup preserve restored old-path references', async () => {
    for (const rename of [false, true]) {
        const state = vault();
        const { source, target, files, caches, app } = state;
        const plugin = await loadedPlugin(state);
        const oldPath = source.path;
        caches.get(target.path).frontmatter.references = [`[[${oldPath}]]`];
        app.fileManager.processFrontMatter = async () => { throw new Error('read-only'); };
        files.delete(oldPath);
        if (rename) {
            source.path = 'Sources/renamed.md';
            files.set(source.path, source);
            caches.set(source.path, caches.get(oldPath));
            await plugin.handleFileRename(source, oldPath);
            await waitForTimers();
            files.delete(source.path);
            source.path = oldPath;
        } else await plugin.handleFileDelete(source);
        files.set(oldPath, source);
        app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
        plugin.seedSourceCache();
        await plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
        await plugin.retryCleanup();
        await plugin.handleFileModify(source);
        await waitForTimers();
        assert.equal(caches.get(target.path).frontmatter.references[0], `[[${oldPath}]]`);
        assert.equal(plugin.pendingCleanup.size, 0);
        plugin.onunload();
    }
});

test('queued cleanup reconciles restored links after waiting and pauses when disabled', async () => {
    for (const restore of [false, true]) {
        const { source, target, caches, app, processor } = vault();
        const blocked = deferred();
        const began = deferred();
        app.fileManager.processFrontMatter = async (file, callback) => { began.resolve(); await blocked.promise; callback(caches.get(file.path).frontmatter); };
        const processing = processor.processFile(source, [rule], options);
        await began.promise;
        caches.get(source.path).links = [];
        const cleanupOptions = { ...options, updateOnDelete: true };
        const cleaning = processor.cleanupRemovedLinks(source, [target.path], [rule], cleanupOptions);
        if (restore) caches.get(source.path).links = [{ link: target.path }];
        else cleanupOptions.updateOnDelete = false;
        blocked.resolve();
        await processing;
        assert.equal(await cleaning, restore);
        assert.equal(caches.get(target.path).frontmatter.references[0], `[[${source.path}]]`);
    }
});

test('cleanup pauses between targets and can finish after re-enabling', async () => {
    const state = vault();
    const { source, target, files, caches, app } = state;
    const other = new TFile('Targets/other.md');
    files.set(other.path, other);
    caches.set(other.path, { frontmatter: { references: [`[[${source.path}]]`] } });
    caches.get(source.path).links.push({ link: other.path });
    const plugin = await loadedPlugin(state);
    caches.get(target.path).frontmatter.references = [`[[${source.path}]]`];
    caches.get(source.path).links = [];
    app.fileManager.processFrontMatter = async (file, callback) => {
        callback(caches.get(file.path).frontmatter);
        plugin.settings.options.updateOnDelete = false;
    };
    await plugin.handleFileModify(source);
    assert.equal(plugin.pendingCleanup.size, 1);
    assert.ok(caches.get(other.path).frontmatter.references);
    plugin.settings.options.updateOnDelete = true;
    app.fileManager.processFrontMatter = async (file, callback) => callback(caches.get(file.path).frontmatter);
    await plugin.retryCleanup();
    assert.equal(plugin.pendingCleanup.size, 0);
    assert.equal(caches.get(other.path).frontmatter.references, undefined);
    plugin.onunload();
});

test('Add Delete and option failures are handled visibly and preserve existing drafts', async () => {
    const plugin = await loadedPlugin(vault());
    const tab = plugin.settingTab;
    tab.containerEl = new Element();
    tab.display();
    const row = tab.containerEl.querySelector('.rule-container');
    row.querySelector('button').onclick();
    editorField(row).change('recoverableDraft');
    plugin.saveData = async () => { throw new Error('read-only settings'); };
    const noticeStart = notices.length;
    tab.addNewRule();
    await waitForTimers();
    assert.equal(plugin.settings.rules.length, 1);
    assert.equal(editorField(tab.containerEl.querySelector('.rule-container')).value, 'recoverableDraft');
    tab.confirmDeleteRule(0, 'Test');
    openedModal.contentEl.querySelectorAll('button').find(button => button.textContent === 'Delete').onclick();
    await waitForTimers();
    assert.equal(plugin.settings.rules.length, 1);
    assert.equal(editorField(tab.containerEl.querySelector('.rule-container')).value, 'recoverableDraft');
    for (const name of ['Preserve history', 'Update on delete', 'Enable logging']) {
        await tab.containerEl.children.find(el => el.name === name).querySelector('input').change(false);
    }
    tab.containerEl.children.find(el => el.name === 'Date format').querySelector('input').change('DD/MM/YYYY');
    tab.hide();
    await waitForTimers();
    const failures = notices.slice(noticeStart);
    assert.ok(failures.some(message => message.includes('Could not add rule')));
    assert.ok(failures.some(message => message.includes('Could not delete rule')));
    assert.equal(failures.filter(message => message.includes('not saved')).length, 4);
    plugin.onunload();
});

test('active date format reaches extraction and processing before debounce and after failed save', async () => {
    for (const valueType of ['date', 'date_and_title']) {
        const state = vault();
        const plugin = await loadedPlugin(state);
        plugin.settings.rules[0].valueType = valueType;
        const tab = plugin.settingTab;
        tab.containerEl = new Element();
        tab.display();
        let reseeds = 0;
        plugin.seedSourceCache = () => { reseeds++; };
        plugin.saveData = async () => { throw new Error('read-only'); };
        const before = plugin.cacheSource(state.source).signature;
        tab.containerEl.children.find(el => el.name === 'Date format').querySelector('input').change('DD/MM/YYYY');
        assert.equal(reseeds, 0);
        assert.notEqual(plugin.cacheSource(state.source).signature, before);
        assert.equal(plugin.dateExtractor.extractDate(state.source), '07/10/2026');
        for (const failedSave of [false, true]) {
            if (failedSave) { tab.hide(); await waitForTimers(); }
            delete state.caches.get(state.target.path).frontmatter.references;
            await plugin.processor.processFile(state.source, plugin.settings.rules, plugin.settings.options);
            const result = state.caches.get(state.target.path).frontmatter.references;
            assert.equal(valueType === 'date' ? result : result.date, '07/10/2026');
        }
        plugin.settings.options.dateFormat = 'YYYY.MM.DD';
        await tab.saveOptions();
        assert.equal(plugin.dateExtractor.extractDate(state.source), '2026.10.07');
        assert.equal(reseeds, 0);
        plugin.onunload();
    }
});

test('failed deferred Add/Delete restores current connected control and preserves outside focus', async () => {
    for (const action of ['add', 'delete']) {
        for (const destination of ['new-rule', 'draft', 'global', 'outside']) {
            if (action === 'delete' && destination === 'new-rule') continue;
            const plugin = await loadedPlugin(vault());
            plugin.settings.rules.push({ ...rule, id: 'other-rule' });
            const tab = plugin.settingTab;
            tab.containerEl = new Element();
            tab.display();
            const otherRow = tab.containerEl.querySelectorAll('.rule-container')[1];
            otherRow.querySelector('button').onclick();
            editorField(otherRow).change('retainedDraft');
            const pending = deferred();
            plugin.saveData = () => pending.promise;
            if (action === 'add') tab.addNewRule();
            else {
                tab.confirmDeleteRule(0, 'Test');
                openedModal.contentEl.querySelectorAll('button').find(button => button.textContent === 'Delete').onclick();
            }
            const draftRow = () => tab.containerEl.querySelectorAll('.rule-container').find(row => row.dataset.ruleId === 'other-rule');
            const globalInput = () => tab.containerEl.children.find(el => el.name === 'Date format').querySelector('input');
            const outside = new Element('input');
            if (destination === 'draft') editorField(draftRow()).focus();
            if (destination === 'global') globalInput().focus();
            if (destination === 'outside') outside.focus();
            const oldFocus = focused;
            pending.reject(new Error('read-only'));
            await waitForTimers();
            const expected = destination === 'new-rule' ? tab.containerEl.querySelector('.add-rule-button')
                : destination === 'draft' ? editorField(draftRow()) : destination === 'global' ? globalInput() : outside;
            assert.equal(focused, expected);
            if (destination !== 'outside') {
                assert.notEqual(focused, oldFocus);
                assert.ok(tab.containerEl.contains(focused));
            }
            assert.equal(editorField(draftRow()).value, 'retainedDraft');
            plugin.onunload();
        }
    }
});

async function viewing(extra = {}, initial = {}) {
    const state = vault();
    const { source, target, caches } = state;
    const storage = new Map();
    state.app.vault.read = async file => {
        const cache = caches.get(file.path);
        return '---\ndate: ' + cache?.frontmatter?.date + '\n---\n' + (cache?.links ?? []).map(link => link.original).join('\n');
    };
    state.app.loadLocalStorage = key => structuredClone(storage.get(key) ?? null);
    state.app.saveLocalStorage = (key, value) => storage.set(key, structuredClone(value));
    const fm = caches.get(target.path).frontmatter = initial;
    const data = caches.get(source.path);
    data.frontmatter.date = '2026-10-07';
    data.links[0].original = '[[note]]';
    data.links.push(...data.links);
    const plugin = await loadedPlugin(state, { preserveHistory: true, reconcileWatchDates: true, ...extra });
    plugin.settings.rules = [{ ...rule, updateField: 'lastWatched', valueType: 'date' }];
    const edit = async (file = source) => {
        await plugin.handleFileModify(file);
        await waitForTimers();
    };
    await edit();
    return { ...state, plugin, fm, data, edit, storage };
}

test('watch dates stay historical by default and reconcile only after the last link', async () => {
    for (const enabled of [false, true]) {
        const { plugin, source, fm, data, edit } = await viewing({ reconcileWatchDates: enabled });
        await plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
        data.links.pop();
        await edit();
        assert.deepEqual([...fm.watchHistory], ['2026-10-07']);
        data.frontmatter.date = '2026-10-04';
        await edit();
        assert.equal(fm.lastWatched, enabled ? '2026-10-04' : '2026-10-07');
        assert.equal(fm.watchHistory.length, enabled ? 1 : 2);
        data.links.pop();
        await edit();
        if (enabled) assert.deepEqual(fm, {});
        else assert.equal(fm.lastWatched, '2026-10-07');
    }
});

test('shared viewing dates survive rename, backdating, deletion and a failed cleanup retry', async () => {
    const { plugin, source, fm, data, edit, files, caches, app } = await viewing();
    const other = new TFile('Sources/other.md');
    files.set(other.path, other);
    caches.set(other.path, structuredClone(data));
    await edit(other);
    const old = source.path;
    files.delete(old);
    caches.delete(old);
    source.path = 'Sources/moved.md';
    files.set(source.path, source);
    caches.set(source.path, data);
    await plugin.handleFileRename(source, old);
    await waitForTimers();
    assert.equal(fm.backlinkWatchSources, undefined);
    data.frontmatter.date = '2026-10-01';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.equal(fm.watchHistory.length, 2);
    files.delete(other.path);
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async () => { throw Error('busy'); };
    await plugin.handleFileDelete(other);
    assert.equal(fm.lastWatched, '2026-10-07');
    app.fileManager.processFrontMatter = write;
    await plugin.retryCleanup();
    assert.deepEqual([...fm.watchHistory], ['2026-10-01']);
    assert.equal(fm.lastWatched, '2026-10-01');
    files.delete(source.path);
    await plugin.handleFileDelete(source);
    assert.deepEqual(fm, {});
});

test('missing and unresolved source caches defer cleanup, and restored links cancel it', async () => {
    const { plugin, source, fm, data, edit, caches } = await viewing();
    caches.delete(source.path);
    await edit();
    assert.equal(plugin.pendingCleanup.size, 1);
    plugin.app.vault.read = async () => '---\ndate: 2026-10-07\n---\n[[note]]';
    caches.set(source.path, {});
    await edit();
    assert.equal(plugin.pendingCleanup.size, 1);
    caches.set(source.path, { links: [{ link: 'unresolved' }] });
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    caches.set(source.path, data);
    await edit();
    assert.equal(plugin.pendingCleanup.size, 0);
    assert.equal(fm.lastWatched, '2026-10-07');
    plugin.app.vault.read = async () => '';
    data.links = [];
    await edit();
    assert.deepEqual(fm, {});
});

test('legacy values survive removal and manual or malformed metadata freezes reconciliation', async () => {
    const legacy = { lastWatched: '2026-10-07', watchHistory: ['2026-10-07'] };
    const { data, fm, edit } = await viewing({}, structuredClone(legacy));
    data.frontmatter.date = '2026-10-08';
    await edit();
    data.links = [];
    await edit();
    assert.equal(JSON.stringify(fm), JSON.stringify(legacy));
    for (const change of [{ lastWatched: '2026-09-01' }, { watchHistory: ['manual'] }]) {
        const state = await viewing();
        Object.assign(state.fm, change);
        const before = JSON.stringify(state.fm);
        state.data.links = [];
        await state.edit();
        assert.equal(JSON.stringify(state.fm), before);
    }
});

test('unprocessed sources protect shared dates and cold-start deletion uses local proof', async () => {
    const { source, files, caches, data, fm, plugin } = await viewing();
    const other = new TFile('Sources/other.md');
    files.set(other.path, other);
    caches.set(other.path, structuredClone(data));
    files.delete(source.path);
    await plugin.handleFileDelete(source);
    assert.equal(fm.lastWatched, '2026-10-07');
    caches.delete(other.path);
    plugin.fileContentCache.clear();
    plugin.seedSourceCache();
    files.delete(other.path);
    await plugin.handleFileDelete(other);
    assert.deepEqual(fm, {});
});

test('failed rename followed by processing and retry cannot strand the old date', async () => {
    const { source, files, caches, data, fm, plugin, app, edit } = await viewing();
    const old = source.path;
    files.delete(old);
    caches.delete(old);
    source.path = 'Sources/new.md';
    files.set(source.path, source);
    caches.set(source.path, data);
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async () => {
        app.fileManager.processFrontMatter = write;
        throw Error('busy');
    };
    await plugin.handleFileRename(source, old);
    await waitForTimers();
    await plugin.retryCleanup();
    data.frontmatter.date = '2026-10-02';
    await edit();
    assert.deepEqual([...fm.watchHistory], ['2026-10-02']);
    files.delete(source.path);
    await plugin.handleFileDelete(source);
    assert.deepEqual(fm, {});
});

test('partial caches cannot erase a date or replace it with a filename fallback', async () => {
    const { source, caches, data, fm, edit, app } = await viewing();
    data.frontmatter.date = '2026-10-09';
    await edit();
    caches.set(source.path, { links: data.links });
    await edit();
    assert.equal(fm.lastWatched, '2026-10-09');
    app.vault.read = async () => '[[note]]';
    caches.set(source.path, { sections: [{}] });
    await edit();
    assert.equal(fm.lastWatched, '2026-10-09');
    app.vault.read = async () => 'No more links';
    await edit();
    assert.deepEqual(fm, {});
});

test('note-supplied proof and malformed local data cannot authorize deletion', async () => {
    const { storage, fm, data, edit } = await viewing();
    fm.backlinkWatchSources = JSON.stringify([...storage.values()][0]);
    for (const key of storage.keys()) storage.set(key, { version: 1, sources: 'bad' });
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.deepEqual([...fm.watchHistory], ['2026-10-07']);
});

test('a partial cache with another resolved link cannot erase a live viewing link', async () => {
    const { files, data, fm, edit, app } = await viewing();
    const other = new TFile('Other.md');
    files.set(other.path, other);
    data.links = [{ link: other.path, original: '[[Other]]' }];
    app.vault.read = async () => '[[Other]] [[note]]';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    app.vault.read = async () => '- [x] done [[Other]]';
    await edit();
    assert.deepEqual(fm, {});
});

test('cold-start edits and unindexed shared links use local records and source text', async () => {
    const { plugin, app, source, files, caches, data, fm, edit } = await viewing();
    const other = new TFile('Sources/shared.md');
    files.set(other.path, other);
    caches.set(other.path, {});
    caches.delete(source.path);
    plugin.fileContentCache.clear();
    plugin.processor.watchIndex.clear();
    plugin.seedSourceCache();
    data.links = [];
    caches.set(source.path, data);
    app.vault.read = async file => file === other ? '[[note]]' : '';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    app.vault.read = async () => '';
    await plugin.retryCleanup();
    assert.deepEqual(fm, {});
});

test('cleanup waits for another source to finish recording shared ownership', async () => {
    const { plugin, app, source, files, caches, data, fm } = await viewing();
    const other = new TFile('Sources/shared.md');
    files.set(other.path, other);
    caches.set(other.path, { ...data, frontmatter: { date: '2026-10-11' } });
    const written = deferred();
    const release = deferred();
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async (file, callback) => {
        await write(file, callback);
        written.resolve();
        await release.promise;
    };
    const processing = plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
    await written.promise;
    files.delete(other.path);
    const deletion = plugin.handleFileDelete(other);
    release.resolve();
    await Promise.all([processing, deletion]);
    assert.deepEqual([...fm.watchHistory], ['2026-10-07']);
});

test('disabling the toggle retires ownership even when manual values look identical', async () => {
    const { plugin, fm, data, edit } = await viewing();
    const tab = plugin.settingTab;
    tab.containerEl = new Element();
    tab.display();
    const toggle = tab.containerEl.querySelectorAll('.setting').find(row => row.name === 'Reconcile watch dates').querySelector('input');
    await toggle.change(false);
    fm.watchHistory = ['2026-10-07'];
    await toggle.change(true);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.deepEqual(fm.watchHistory, ['2026-10-07']);
});

test('a replaced target at the same path retains its dates', async () => {
    const { target, data, fm, edit } = await viewing();
    target.stat.ctime++;
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('rename with incomplete date and missing target metadata defers removal', async () => {
    const { plugin, source, target, files, caches, data, fm } = await viewing();
    const old = source.path;
    files.delete(old);
    caches.delete(old);
    source.path = 'Sources/renamed.md';
    files.set(source.path, source);
    caches.set(source.path, { links: data.links });
    caches.delete(target.path);
    await plugin.handleFileRename(source, old);
    assert.equal(plugin.pendingCleanup.size, 1);
    caches.set(target.path, { frontmatter: fm });
    await plugin.retryCleanup();
    assert.equal(fm.lastWatched, '2026-10-07');
    caches.set(source.path, data);
    await plugin.retryCleanup();
    assert.equal(plugin.pendingCleanup.size, 0);
    await waitForTimers();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('missing frontmatter with live frontmatter links defers retirement', async () => {
    const { caches, source, fm, app, edit } = await viewing();
    caches.set(source.path, { frontmatterLinks: [{ key: 'related', link: 'Targets/note.md', original: '[[note]]' }] });
    app.vault.read = async () => '---\nrelated: "[[note]]"\n---';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('a stale but valid date cannot hide a second source supporting a retiring date', async () => {
    const { files, caches, source, fm, app, plugin } = await viewing();
    const other = new TFile('Sources/other.md');
    files.set(other.path, other);
    caches.set(other.path, { frontmatter: { date: '2026-10-01' } });
    app.vault.read = async () => '---\ndate: 2026-10-07\n---\n[[note]]';
    files.delete(source.path);
    await plugin.handleFileDelete(source);
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.equal(plugin.pendingCleanup.size, 1);
});

test('adding an explicit date equal to a filename fallback schedules reconciliation', async () => {
    const { source, target, caches, data, edit, fm } = await viewing();
    data.links = [];
    await edit();
    delete data.frontmatter.date;
    data.links = [{ link: target.path, original: '[[note]]' }];
    await edit();
    assert.deepEqual(fm, {});
    caches.get(source.path).frontmatter.date = '2026-10-07';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('missing target does not block cleanup of another target', async () => {
    const { files, caches, data, edit, target, plugin } = await viewing();
    const other = new TFile('Targets/other.md');
    files.set(other.path, other);
    const second = {};
    caches.set(other.path, { frontmatter: second });
    data.links.push({ link: other.path, original: '[[other]]' });
    await edit();
    assert.equal(second.lastWatched, '2026-10-07');
    files.delete(target.path);
    data.links = [];
    await edit();
    assert.deepEqual(second, {});
    assert.equal(plugin.pendingCleanup.size, 1);
});

test('bulk processing reconciles a shared target once per run', async () => {
    const { app, files, caches, plugin, data } = await viewing();
    const other = new TFile('Sources/another.md');
    files.set(other.path, other);
    caches.set(other.path, structuredClone(data));
    let writes = 0;
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async (...args) => { writes++; await write(...args); };
    await plugin.processor.processAllFiles(plugin.settings.rules, plugin.settings.options);
    assert.equal(writes, 1);
});

test('external links, checkboxes and embeds do not keep a removed viewing date', async () => {
    const { data, app, fm, edit } = await viewing();
    data.links = [];
    data.embeds = [{ original: '![[image.png]]' }];
    app.vault.read = async () => '- [ ] (todo)\n[reference](https://example.org)\n![[image.png]]';
    await edit();
    assert.deepEqual(fm, {});
});

test('manual ownership conflicts stay paused and do not block another target', async () => {
    const { files, caches, data, fm, edit } = await viewing();
    const other = new TFile('Targets/other.md');
    files.set(other.path, other);
    const second = {};
    caches.set(other.path, { frontmatter: second });
    fm.lastWatched = '2026-10-01';
    data.links.push({ link: other.path, original: '[[other]]' });
    await edit();
    assert.equal(second.lastWatched, '2026-10-07');
    fm.lastWatched = '2026-10-07';
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.deepEqual(second, {});
});

test('target edits invalidate ownership even if the original value is later restored', async () => {
    const { target, fm, data, edit } = await viewing();
    fm.lastWatched = '2026-10-01';
    await edit(target);
    fm.lastWatched = '2026-10-07';
    await edit(target);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('deferred backdating retries without another source change', async () => {
    const { plugin, files, caches, fm, data, edit } = await viewing();
    const other = new TFile('Sources/another.md');
    files.set(other.path, other);
    data.frontmatter.date = '2026-10-02';
    await edit();
    assert.equal(plugin.processor.deferredCount, 1);
    caches.set(other.path, { links: [] });
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 0);
    assert.equal(fm.lastWatched, '2026-10-02');
});

test('disabling a rule while checking note text prevents deletion', async () => {
    const { plugin, app, fm, data, source } = await viewing();
    data.links = [];
    app.vault.read = async () => {
        plugin.settings.rules[0].enabled = false;
        return '';
    };
    await plugin.handleFileModify(source);
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('a partial tag index keeps cleanup pending until the target is indexed', async () => {
    const state = vault();
    const { app, source, target, caches } = state;
    const storage = new Map();
    app.loadLocalStorage = key => structuredClone(storage.get(key) ?? null);
    app.saveLocalStorage = (key, value) => storage.set(key, structuredClone(value));
    caches.get(source.path).links[0].original = '[[note]]';
    app.vault.read = async () => '---\ndate: 2026-10-07\n---\n' + (caches.get(source.path).links.length ? '[[note]]' : '');
    const plugin = await loadedPlugin(state, { preserveHistory: true, reconcileWatchDates: true });
    plugin.settings.rules = [{ ...rule, targetFolder: undefined, targetTag: 'tv', updateField: 'lastWatched', valueType: 'date' }];
    const targetData = caches.get(target.path);
    targetData.tags = [{ tag: '#tv' }];
    targetData.frontmatter.tags = ['tv'];
    caches.delete(target.path);
    caches.get(source.path).frontmatter.date = '2026-10-07';
    await plugin.handleFileModify(source);
    await waitForTimers();
    assert.equal(plugin.processor.deferredCount, 1);
    const read = app.vault.read;
    app.vault.read = async file => file === target ? '---\ntags: [tv]\n---\n' : read(file);
    caches.set(target.path, {});
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 1);
    caches.set(target.path, targetData);
    const links = caches.get(source.path).links;
    caches.get(source.path).links = [];
    app.vault.read = async () => '---\ndate: 2026-10-07\n---\n[[note]]';
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 1);
    caches.get(source.path).links = links;
    app.vault.read = read;
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 0);
    assert.equal(targetData.frontmatter.lastWatched, '2026-10-07');
    caches.set(target.path, {});
    caches.get(source.path).links = [];
    await plugin.handleFileModify(source);
    assert.equal(plugin.pendingCleanup.size, 1);
    caches.set(target.path, targetData);
    delete targetData.frontmatter.tags;
    await plugin.retryCleanup();
    assert.equal(targetData.frontmatter.lastWatched, '2026-10-07');
    targetData.frontmatter.tags = ['tv'];
    await plugin.retryCleanup();
    assert.deepEqual(targetData.frontmatter, { tags: ['tv'] });
});

test('reset keeps oversized manual history intact during subsequent ordinary updates', async () => {
    const original = Array.from({ length: 102 }, (_, index) => new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10));
    const { plugin, fm, data, edit } = await viewing({}, { watchHistory: [...original] });
    const tab = plugin.settingTab;
    tab.containerEl = new Element();
    tab.display();
    await tab.containerEl.querySelectorAll('.setting').find(row => row.name === 'Reconcile watch dates').querySelector('input').change(false);
    data.frontmatter.date = '2026-10-10';
    await edit();
    assert.deepEqual([...fm.watchHistory], [...original, '2026-10-07', '2026-10-10']);
});

test('source modification during a read defers destructive reconciliation', async () => {
    const { source, app, fm, data, edit, plugin } = await viewing();
    source.stat.mtime = 100;
    data.links = [];
    app.vault.read = async () => {
        source.stat.mtime++;
        return '';
    };
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.equal(plugin.pendingCleanup.size, 1);
    app.vault.read = async () => '';
    await plugin.retryCleanup();
    assert.deepEqual(fm, {});
});

test('removing the entire target YAML block retires proof before identical manual restoration', async () => {
    const { target, caches, plugin, data, edit, fm } = await viewing();
    caches.set(target.path, {});
    await plugin.handleFileModify(target, 'No properties remain.');
    caches.set(target.path, { frontmatter: fm });
    await edit(target);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.deepEqual([...fm.watchHistory], ['2026-10-07']);
});

test('target deletion retires proof even if the same path and creation time return', async () => {
    const { target, files, plugin, data, edit, fm } = await viewing();
    files.delete(target.path);
    await plugin.handleFileDelete(target);
    files.set(target.path, new TFile(target.path));
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('escaped links in current YAML can contradict a partial index', async () => {
    const { app, data, fm, edit } = await viewing();
    data.links = [];
    app.vault.read = async () => '---\ndate: 2026-10-07\nrelated: "\\u005b\\u005bnote]]"\n---';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('final unlink preserves oversized history protection without retaining deletion authority', async () => {
    const original = Array.from({ length: 102 }, (_, index) => new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10));
    const { plugin, fm, data, edit, target } = await viewing({}, { watchHistory: [...original] });
    data.links = [];
    await edit();
    assert.deepEqual([...fm.watchHistory], original);
    plugin.settings.options.reconcileWatchDates = false;
    data.links = [{ link: target.path, original: '[[note]]' }];
    await edit();
    assert.deepEqual([...fm.watchHistory], [...original, '2026-10-07']);
});

test('an indexed event from the prior write cannot freeze the next queued refresh', async () => {
    const { source, target, app, plugin, fm, data, edit } = await viewing();
    const entered = deferred();
    const release = deferred();
    const read = app.vault.read;
    app.vault.read = async file => {
        entered.resolve();
        await release.promise;
        return read(file);
    };
    data.frontmatter.date = '2026-10-02';
    const update = plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
    await entered.promise;
    const priorEvent = plugin.handleFileModify(target);
    release.resolve();
    await Promise.all([priorEvent, update]);
    assert.equal(fm.lastWatched, '2026-10-02');
    data.links = [];
    await edit();
    assert.deepEqual(fm, {});
});

test('a decoded property with an empty link index still protects its date', async () => {
    const { app, data, fm, edit } = await viewing();
    data.links = [];
    data.frontmatter.related = '[[note]]';
    data.frontmatterLinks = [];
    app.vault.read = async () => '---\ndate: 2026-10-07\nrelated: "\\u005b\\u005bnote]]"\n---';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('an old event after a completed correction pauses ambiguous ownership', async () => {
    const { app, target, plugin, fm, data, edit } = await viewing();
    const previous = JSON.stringify(fm);
    data.frontmatter.date = '2026-10-03';
    await edit();
    const read = app.vault.read;
    app.vault.read = async file => file === target ? '---\n' + JSON.stringify(fm) + '\n---' : read(file);
    await plugin.handleFileModify(target, '---\n' + previous + '\n---');
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-03');
});

test('a moved target retains history protection without transferring deletion authority', async () => {
    const original = Array.from({ length: 102 }, (_, index) => new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10));
    const { plugin, fm, files, caches, data, edit, target } = await viewing({}, { watchHistory: [...original] });
    const old = target.path;
    files.delete(old);
    target.path = 'Targets/renamed.md';
    files.set(target.path, target);
    caches.set(target.path, caches.get(old));
    caches.delete(old);
    await plugin.handleFileRename(target, old);
    data.links = [{ link: target.path, original: '[[note]]' }];
    plugin.settings.options.reconcileWatchDates = false;
    data.frontmatter.date = '2026-10-10';
    await edit();
    assert.deepEqual([...fm.watchHistory], [...original, '2026-10-07', '2026-10-10']);
});

test('YAML change events and unrelated unresolved notes allow last-link removal', async () => {
    const { data, edit, plugin, target, app, fm } = await viewing();
    await plugin.handleFileModify(target, '---\nlastWatched: 2026-10-07\nwatchHistory:\n  - 2026-10-07\n---\n');
    data.embeds = [{ original: '![[image.png]]' }];
    data.links = [{ link: 'Shopping', original: '[[Shopping]]' }];
    app.vault.read = async () => '---\ndate: 2026-10-07\n---\n- [ ] [[Shopping]]\n![[image.png]]';
    await edit();
    assert.deepEqual(fm, {});
});

test('backdating waits for both positive and negative link indexes to match the source', async () => {
    for (const stalePositive of [true, false]) {
        const { app, plugin, fm, data, edit } = await viewing();
        data.frontmatter.date = '2026-10-03';
        const links = data.links;
        if (!stalePositive) data.links = [];
        app.vault.read = async () => '---\ndate: 2026-10-03\n---\n' + (stalePositive ? '' : '[[note]]');
        await edit();
        assert.equal(fm.lastWatched, '2026-10-07');
        data.links = stalePositive ? [] : links;
        await edit();
        await plugin.retryCleanup();
        assert.equal(fm.lastWatched, stalePositive ? undefined : '2026-10-03');
    }
});

test('failed conflict persistence quarantines the target even after identical restoration', async () => {
    const { app, plugin, target, fm, data, edit } = await viewing();
    const save = app.saveLocalStorage;
    app.saveLocalStorage = () => { throw Error('storage unavailable'); };
    fm.lastWatched = '2026-10-01';
    await assert.rejects(plugin.handleFileModify(target), /storage unavailable/);
    app.saveLocalStorage = save;
    fm.lastWatched = '2026-10-07';
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('an acknowledged previous plugin value is not reusable as a delayed event', async () => {
    const { app, plugin, target, fm, data, edit } = await viewing();
    const previous = '---\n' + JSON.stringify(fm) + '\n---';
    await plugin.handleFileModify(target, previous);
    data.frontmatter.date = '2026-10-03';
    await edit();
    const read = app.vault.read;
    app.vault.read = async file => file === target ? '---\n' + JSON.stringify(fm) + '\n---' : read(file);
    await plugin.handleFileModify(target, previous);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-03');
});

test('failed target retirement cannot transfer authority to an identical replacement', async () => {
    for (const rename of [false, true]) {
        const { target, files, plugin, app, data, edit, fm } = await viewing();
        const path = target.path;
        files.delete(path);
        const save = app.saveLocalStorage;
        app.saveLocalStorage = () => { throw Error('storage unavailable'); };
        if (rename) {
            target.path = 'Targets/moved.md';
            files.set(target.path, target);
            await plugin.handleFileRename(target, path);
        } else await plugin.handleFileDelete(target);
        app.saveLocalStorage = save;
        files.set(path, new TFile(path));
        data.links = [];
        await edit();
        assert.equal(fm.lastWatched, '2026-10-07');
    }
});

test('a failed ownership reset restores the toggle and reports the failure', async () => {
    const { app, plugin } = await viewing();
    const tab = plugin.settingTab;
    tab.containerEl = new Element();
    tab.display();
    const toggle = tab.containerEl.querySelectorAll('.setting').find(row => row.name === 'Reconcile watch dates').querySelector('input');
    app.saveLocalStorage = () => { throw Error('storage unavailable'); };
    await toggle.change(false);
    assert.equal(plugin.settings.options.reconcileWatchDates, true);
    assert.equal(toggle.value, true);
    assert.match(tab.containerEl.querySelector('.watch-status').textContent, /still enabled/);
});

test('stale ordinary links cannot validate an embed or code sample', async () => {
    for (const body of ['    <!--\n\n` --> [[note]]`', '```js`example\n\n```\n[[note]]\n```', '``a```b`[[note]]``', '$[[note]]$', '<pre>[[note]]</pre>', '![[note]]', '`[[note]]`', '`[[note]] [[note]]`', '%% [[note]] %%', '  \t[[note]]', '````\nexample\n```\n[[note]]\n````']) {
        const { app, data, edit, fm } = await viewing();
        data.frontmatter.date = '2026-10-03';
        app.vault.read = async () => '---\ndate: 2026-10-03\n---\n' + body;
        await edit();
        assert.equal(fm.lastWatched, '2026-10-07');
    }
});

test('recording another source on the same date creates no phantom write', async () => {
    const { app, plugin, target, files, caches, fm, data, edit } = await viewing();
    const previous = '---\n' + JSON.stringify(fm) + '\n---';
    await plugin.handleFileModify(target, previous);
    const other = new TFile('Sources/another.md');
    files.set(other.path, other);
    caches.set(other.path, structuredClone(data));
    await edit(other);
    data.frontmatter.date = '2026-10-03';
    caches.get(other.path).frontmatter.date = '2026-10-03';
    await edit();
    const read = app.vault.read;
    app.vault.read = async file => file === target ? '---\n' + JSON.stringify(fm) + '\n---' : read(file);
    await plugin.handleFileModify(target, previous);
    files.delete(other.path);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-03');
});

test('nested daily note keeps its viewing date through retry and one remaining link', async () => {
    const state = vault();
    const { source, target, files, caches, app } = state;
    const data = caches.get(source.path);
    const fm = caches.get(target.path).frontmatter;
    files.clear();
    caches.clear();
    source.path = 'Daily/2026/10/2026-10-07 - Example.md';
    target.path = 'Media/TV/Example.md';
    files.set(source.path, source);
    files.set(target.path, target);
    data.frontmatter.date = '2026-10-07';
    data.links = Array(2).fill({ link: target.path, original: '[[Example]]' });
    caches.set(source.path, data);
    caches.set(target.path, { frontmatter: fm });
    const storage = new Map();
    app.loadLocalStorage = key => structuredClone(storage.get(key) ?? null);
    app.saveLocalStorage = (key, value) => storage.set(key, structuredClone(value));
    app.vault.read = async () => '---\ndate: 2026-10-07\n---\n' + '[[Example]]\n'.repeat(data.links.length);
    const plugin = await loadedPlugin(state, { preserveHistory: true, reconcileWatchDates: true });
    plugin.settings.rules = [{ ...rule, sourcePattern: 'Daily/*', targetFolder: 'Media/TV', updateField: 'lastWatched', valueType: 'date' }];
    for (const count of [2, 2, 1, 0]) {
        data.links.length = count;
        await Promise.all([plugin.handleFileModify(source), plugin.handleFileModify(source)]);
        await waitForTimers();
        await plugin.retryCleanup();
        if (count) {
            assert.equal(fm.lastWatched, '2026-10-07');
            assert.deepEqual([...fm.watchHistory], ['2026-10-07']);
        } else assert.deepEqual(fm, {});
    }
});

test('escaped embed punctuation cannot hide a surviving link', async () => {
    const { data, app, fm, edit } = await viewing();
    data.links = [];
    data.embeds = [{ original: '![[note]]' }];
    app.vault.read = async () => '\\![[note]]';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('ownership acknowledgments are consumed before the frontmatter promise resolves', async () => {
    const { app, plugin, target, fm, data, edit } = await viewing();
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async (file, callback) => {
        await write(file, callback);
        await plugin.handleFileModify(target, '---\n' + JSON.stringify(fm) + '\n---');
    };
    data.frontmatter.date = '2026-10-05';
    await edit();
    const previous = '---\n' + JSON.stringify(fm) + '\n---';
    app.fileManager.processFrontMatter = write;
    data.frontmatter.date = '2026-10-02';
    await edit();
    const read = app.vault.read;
    app.vault.read = async file => file === target ? '---\n' + JSON.stringify(fm) + '\n---' : read(file);
    await plugin.handleFileModify(target, previous);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-02');
});

test('closed inline code before a viewing link does not block backdating', async () => {
    const { data, app, edit, fm } = await viewing();
    data.frontmatter.date = '2026-10-01';
    app.vault.read = async () => '---\ndate: 2026-10-01\n---\nUse `npm test`.\n[[note]]';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-01');
});

test('partial caches cannot establish support using YAML comments or indented code', async () => {
    for (const yaml of [true, false]) {
        const { app, data, fm, edit, target } = await viewing();
        data.frontmatter.date = '2026-10-03';
        const text = yaml ? '---\ndate: 2026-10-03\n# related: "[[note]]"\n---\n' : '---\ndate: 2026-10-03\n---\n    [[note]]';
        if (yaml) {
            data.links = [];
            data.frontmatter.related = '[[note]]';
            data.frontmatterLinks = [{ key: 'related', link: target.path, original: '[[note]]' }];
        } else data.links[0].position = { start: { offset: text.indexOf('[[note]]') } };
        app.vault.read = async () => text;
        await edit();
        assert.equal(fm.lastWatched, '2026-10-07');
    }
});

test('a stale new source and malformed external link cannot override a viewing date', async () => {
    const { app, data, fm, edit, files, caches, plugin, source } = await viewing();
    const other = new TFile('Sources/other.md');
    files.set(other.path, other);
    caches.set(other.path, { ...data, frontmatter: { date: '2026-10-09' } });
    app.vault.read = async file => file === other ? '---\ndate: 2026-10-09\n---\n' : '[broken](https://example.org unfinished [[note]] )';
    await plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
    assert.equal(fm.lastWatched, '2026-10-07');
    files.delete(other.path);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('unmatched edits during initial ownership acquisition pause reconciliation', async () => {
    const { app, data, fm, edit, plugin, target } = await viewing();
    data.links = [];
    await edit();
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async (file, callback) => {
        await write(file, callback);
        await plugin.handleFileModify(target, 'No YAML');
        await plugin.handleFileModify(target, '---\n' + JSON.stringify(fm) + '\n---');
    };
    data.links = [{ link: target.path, original: '[[note]]' }];
    await edit();
    app.fileManager.processFrontMatter = write;
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('an event matching the committed date during the next write does not pause updates', async () => {
    const { app, target, plugin, data, edit, fm } = await viewing();
    const previous = '---\n' + JSON.stringify(fm) + '\n---';
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async (file, callback) => {
        await write(file, callback);
        await plugin.handleFileModify(target, previous);
    };
    data.frontmatter.date = '2026-10-02';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-02');
    app.fileManager.processFrontMatter = write;
    data.links = [];
    await edit();
    assert.deepEqual(fm, {});
});

test('empty watch template properties are populated and restored exactly', async () => {
    for (const blank of [null, '']) {
        const { data, fm, edit } = await viewing({}, { lastWatched: blank, watchHistory: blank });
        assert.equal(fm.lastWatched, '2026-10-07');
        assert.deepEqual([...fm.watchHistory], ['2026-10-07']);
        data.links = [];
        await edit();
        assert.deepEqual(fm, { lastWatched: blank, watchHistory: blank });
    }
});

test('an unreadable record cannot authorize later deletion after manual restoration', async () => {
    const { app, target, plugin, fm, data, edit } = await viewing();
    const read = app.loadLocalStorage;
    app.loadLocalStorage = () => { throw Error('unavailable'); };
    await plugin.handleFileModify(target, 'No properties');
    app.loadLocalStorage = read;
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('conflicts observed during a rejected write survive manual restoration', async () => {
    const { app, target, plugin, source, fm, data, edit } = await viewing();
    data.frontmatter.date = '2026-10-03';
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async (file, callback) => {
        callback(structuredClone(fm));
        await plugin.handleFileModify(target, 'No properties');
        throw Error('rejected');
    };
    await assert.rejects(plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options), /rejected/);
    app.fileManager.processFrontMatter = write;
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('escaped delimiters cannot validate a stale link inside inline code', async () => {
    const { app, data, fm, edit } = await viewing();
    const body = '---\ndate: 2026-10-03\n---\n\\` example `[[note]]`';
    data.frontmatter.date = '2026-10-03';
    data.links[0].position = { start: { offset: body.indexOf('[[note]]') } };
    app.vault.read = async () => body;
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('retry pending cleanup retries a rejected backdate without another edit', async () => {
    const { app, plugin, data, fm, edit } = await viewing();
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async () => { throw Error('busy'); };
    data.frontmatter.date = '2026-10-03';
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    app.fileManager.processFrontMatter = write;
    await plugin.retryCleanup();
    assert.equal(fm.lastWatched, '2026-10-03');
    assert.equal(plugin.processor.deferredCount, 0);
});

test('missing baseline fields cannot turn manual dates into owned dates', async () => {
    const { storage, fm, data, edit } = await viewing({}, { lastWatched: '2026-10-07', watchHistory: ['2026-10-07'] });
    for (const record of storage.values()) {
        delete record.latest;
        delete record.history;
    }
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.deepEqual([...fm.watchHistory], ['2026-10-07']);
});

test('a rejected backdate does not strand subsequent targets', async () => {
    const { app, plugin, target, files, caches, fm, data, edit } = await viewing();
    const other = new TFile('Targets/other.md');
    const second = {};
    files.set(other.path, other);
    caches.set(other.path, { frontmatter: second });
    data.links.push({ link: other.path, original: '[[other]]' });
    await edit();
    const write = app.fileManager.processFrontMatter;
    app.fileManager.processFrontMatter = async (file, update) => {
        if (file === target) throw Error('busy');
        await write(file, update);
    };
    data.frontmatter.date = '2026-10-03';
    await edit();
    assert.equal(second.lastWatched, '2026-10-03');
    assert.equal(fm.lastWatched, '2026-10-07');
    app.fileManager.processFrontMatter = write;
    await plugin.retryCleanup();
    assert.equal(fm.lastWatched, '2026-10-03');
    assert.equal(plugin.processor.deferredCount, 0);
});

test('unreadable ownership keeps backdates pending without changing the target', async () => {
    const { app, data, fm, edit, plugin } = await viewing();
    app.loadLocalStorage = () => { throw Error('unavailable'); };
    data.frontmatter.date = '2026-10-03';
    await edit();
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 1);
    assert.equal(fm.lastWatched, '2026-10-07');
});

test('moving a deferred target drops its obsolete retry', async () => {
    const { app, plugin, files, data, edit, target } = await viewing();
    data.frontmatter.date = '2026-10-03';
    app.vault.read = async () => '';
    await edit();
    assert.equal(plugin.processor.deferredCount, 1);
    const old = target.path;
    files.delete(old);
    target.path = 'Archive/moved.md';
    files.set(target.path, target);
    await plugin.handleFileRename(target, old);
    assert.equal(plugin.processor.deferredCount, 0);
});

test('an excluded property or list code cannot validate a stale body link', async () => {
    for (const body of ['-     [[note]]', '1.\t[[note]]', '']) {
        const { data, app, edit, fm } = await viewing();
        data.frontmatter.date = '2026-10-03';
        data.frontmatter.watchHistory = ['[[note]]'];
        data.frontmatterLinks = [{ ...data.links[0], key: 'watchHistory.0' }];
        app.vault.read = async () => '---\ndate: 2026-10-03\nwatchHistory: ["[[note]]"]\n---\n' + body;
        data.links[0].position = { start: { offset: (await app.vault.read()).lastIndexOf('[[note]]') } };
        await edit();
        assert.equal(fm.lastWatched, '2026-10-07');
    }
});

test('failed persistence cannot expose oversized histories to ordinary truncation', async () => {
    const original = Array.from({ length: 102 }, (_, i) => new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10));
    const { plugin, app, fm, data, edit, files, caches, target } = await viewing({}, { watchHistory: [...original] });
    const save = app.saveLocalStorage;
    app.saveLocalStorage = (key, value) => {
        if (value) throw Error('full');
        save(key, value);
    };
    data.frontmatter.date = '2026-10-08';
    await edit();
    const old = target.path;
    files.delete(old);
    target.path = 'Targets/moved.md';
    files.set(target.path, target);
    caches.set(target.path, caches.get(old));
    caches.delete(old);
    await plugin.handleFileRename(target, old);
    data.links = [{ link: target.path, original: '[[moved]]' }];
    plugin.settings.options.updateOnDelete = false;
    data.frontmatter.date = '2026-10-10';
    await edit();
    assert.deepEqual([...fm.watchHistory], [...original, '2026-10-08', '2026-10-10']);
});

test('a suspended refresh cannot put a moved target back in the retry queue', async () => {
    const { plugin, files, target, app, edit, data } = await viewing();
    data.frontmatter.date = '2026-10-03';
    app.vault.read = async () => {
        const old = target.path;
        files.delete(old);
        target.path = 'Archive/moved.md';
        files.set(target.path, target);
        await plugin.handleFileRename(target, old);
        return '';
    };
    await edit();
    assert.equal(plugin.processor.deferredCount, 0);
});

test('the remaining shared contributor must still contain the link', async () => {
    const { plugin, fm, data, edit, files, caches, app } = await viewing();
    const other = new TFile('Sources/other.md');
    files.set(other.path, other);
    caches.set(other.path, structuredClone(data));
    await edit(other);
    app.vault.read = async () => '---\ndate: 2026-10-07\n---\n';
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2026-10-07');
    assert.ok(plugin.pendingCleanup.size);
    caches.get(other.path).links = [];
    await plugin.retryCleanup();
    assert.deepEqual(fm, {});
});

test('a new body-only tag is ineligible rather than permanently pending', async () => {
    const { plugin, source, caches, target, fm, storage } = await viewing();
    storage.clear();
    delete fm.lastWatched;
    delete fm.watchHistory;
    caches.get(target.path).tags = [{ tag: '#tv' }];
    plugin.settings.rules = [{ ...rule, targetFolder: undefined, targetTag: 'tv', updateField: 'lastWatched', valueType: 'date' }];
    await plugin.processor.processFile(source, plugin.settings.rules, plugin.settings.options);
    assert.equal(plugin.processor.deferredCount, 0);
    assert.deepEqual(fm, {});
});

test('bulk retry verifies every deferred source even after target deduplication', async () => {
    const { app, files, caches, plugin, data, storage, fm } = await viewing();
    storage.clear();
    delete fm.lastWatched;
    delete fm.watchHistory;
    const other = new TFile('Sources/another.md');
    files.set(other.path, other);
    const second = structuredClone(data);
    second.frontmatter.date = '2026-10-08';
    caches.set(other.path, second);
    const undated = new TFile('Sources/undated.md');
    files.set(undated.path, undated);
    caches.set(undated.path, { ...structuredClone(data), frontmatter: {} });
    const read = app.vault.read;
    const text = await read(other);
    app.vault.read = async () => '';
    await plugin.processor.processAllFiles(plugin.settings.rules, plugin.settings.options);
    assert.equal(plugin.processor.deferredCount, 1);
    const links = second.links;
    second.links = [];
    app.vault.read = async file => file === other ? text : read(file);
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 1);
    assert.deepEqual(fm, {});
    second.links = links;
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 0);
    assert.equal(fm.lastWatched, '2026-10-08');
    assert.deepEqual([...fm.watchHistory], ['2026-10-07', '2026-10-08']);
});

test('unloading during a watch retry suppresses its completion notice', async () => {
    const { plugin } = await viewing();
    const blocked = deferred();
    plugin.processor.retryWatchDates = () => blocked.promise;
    const retry = plugin.retryCleanup();
    const before = notices.length;
    plugin.onunload();
    blocked.resolve();
    await retry;
    assert.equal(notices.length, before);
});

test('one watch rule can target two folder trees without matching journals or siblings', () => {
    const { engine, source } = vault();
    const limited = { ...rule, targetFolder: 'Media/*', onlyFolders: 'Media/Movies | Media/TV/' };
    for (const [folder, count] of [['Movies', 1], ['TV/Drama', 1], ['MoviesExtra', 0], ['Journal', 0], ['Cast & Crew', 0]]) {
        const file = new TFile('Media/' + folder + '/note.md');
        assert.equal(engine.findApplicableRules(source, file, [limited]).length, count);
        assert.equal(engine.matchesTargetCriteria({ ...limited, onlyFolders: undefined }, file), true);
    }
    for (const onlyFolders of ['Media/Movies|', 'Media/*', '../Media', '/Media', 'Media//TV', null]) {
        assert.equal(engine.validateRule({ ...limited, onlyFolders }).isValid, false);
    }
});

test('narrowing keeps owned corrections and undo, and drops excluded deferred targets', async () => {
    const { plugin, data, fm, edit, target, source, app } = await viewing({}, { lastWatched: '2025-01-01', watchHistory: ['2025-01-01'] });
    const watch = plugin.settings.rules[0];
    watch.onlyFolders = 'Targets | Elsewhere';
    data.frontmatter.date = '2026-10-06';
    await edit();
    await edit();
    assert.deepEqual([...fm.watchHistory], ['2025-01-01', '2026-10-06']);
    data.links = [];
    await edit();
    assert.equal(fm.lastWatched, '2025-01-01');
    assert.deepEqual([...fm.watchHistory], ['2025-01-01']);
    app.fileManager.processFrontMatter = async () => assert.fail('excluded target touched');
    plugin.processor.deferWatch(target, source);
    watch.onlyFolders = 'Elsewhere';
    await plugin.retryCleanup();
    assert.equal(plugin.processor.deferredCount, 0);
    target.path = 'Journal/moved.md';
    assert.equal(plugin.ruleEngine.matchesTargetCriteria(watch, target), false);
});

test('excluded linked notes are untouched on edit, removal and uncached cleanup', async () => {
    const { plugin, app, target, caches, data, source, edit, fm } = await viewing();
    const before = structuredClone(fm);
    plugin.settings.rules[0] = { ...plugin.settings.rules[0], onlyFolders: 'Other' };
    plugin.settings.rules[0].enabled = false;
    const observe = plugin.processor.observeWatchTarget.bind(plugin.processor);
    plugin.processor.observeWatchTarget = async file => {
        assert.notEqual(file, target);
        await observe(file);
    };
    await edit(target);
    plugin.settings.rules[0].enabled = true;
    app.fileManager.processFrontMatter = async () => assert.fail('excluded write');
    data.frontmatter.date = '2026-10-06';
    await edit();
    data.links = [];
    await edit();
    caches.delete(target.path);
    assert.equal(await plugin.processor.cleanupRemovedLinks(source, [target.path], plugin.settings.rules, plugin.settings.options), true);
    assert.deepEqual(structuredClone(fm), before);
});

test('superseded rules cannot fall through to ordinary metadata writes', async () => {
    const { app, source, processor } = vault();
    const rules = [rule, { ...rule, priority: 2, id: 'watch', updateField: 'lastWatched', valueType: 'date' }];
    const fm = {};
    app.fileManager.processFrontMatter = async (_, callback) => {
        rules[1] = { ...rules[1], onlyFolders: 'Other' };
        callback(fm);
    };
    await processor.processFile(source, rules, options);
    assert.ok(fm.references);
    assert.equal(fm.lastWatched, undefined);
});

test('ordinary additions and removals recheck the target during the write', async () => {
    for (const remove of [true, false]) {
        const { app, source, processor, target } = vault();
        const rules = [{ ...rule, onlyFolders: 'Targets' }];
        if (remove) app.metadataCache.getFileCache(source).links = [];
        const fm = remove ? { references: ['[[' + source.path + ']]'] } : {};
        const before = structuredClone(fm);
        app.fileManager.processFrontMatter = async (_, callback) => {
            target.path = 'Journal/moved.md';
            callback(fm);
        };
        if (remove) await processor.cleanupRemovedLinks(source, [target.path], rules, { ...options, updateOnDelete: true });
        else await processor.processFile(source, rules, options);
        assert.equal(target.path, "Journal/moved.md");
        assert.deepEqual(fm, before);
    }
});
