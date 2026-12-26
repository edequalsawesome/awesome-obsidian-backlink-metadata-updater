import { App, moment, Notice, TFile } from 'obsidian';
import { PluginOptions, Rule } from '../types';

export function tracksWatchDates(rule: Rule, rules: Rule[], options: PluginOptions): boolean {
    return rule.enabled && rules.includes(rule) && options.reconcileWatchDates === true && options.updateOnDelete === true
        && options.dateFormat === 'YYYY-MM-DD' && rule.updateField === 'lastWatched'
        && rule.valueType === 'date' && (rule.preserveHistory ?? options.preserveHistory) === true
        && !rules.some(other => other !== rule && ['lastWatched', 'watchHistory', 'watch', 'date'].includes(other.updateField));
}

interface Ledger {
    version: 1;
    rule: string;
    created: number;
    reset: number | null;
    conflicted?: boolean;
    baseline: string;
    latest?: string | null;
    history?: string[] | null | '';
    sources: [string, string][];
}

export function validWatchDate(date: unknown): date is string {
    return typeof date === 'string' && moment(date, 'YYYY-MM-DD', true).isValid();
}

export function watchKey(path: string): string {
    return 'backlink-metadata-updater:watch:' + path;
}

const quarantined = new WeakMap<App, Set<string>>();

export function isWatchQuarantined(app: App, path: string): boolean {
    return quarantined.get(app)?.has(path) ?? false;
}

function quarantine(app: App, path: string): void {
    const paths = quarantined.get(app) ?? new Set<string>();
    paths.add(path);
    quarantined.set(app, paths);
    new Notice('Watch ownership could not be saved. Reconciliation paused for ' + path + '. Reset before reloading.');
}

export function resetWatchOwnership(app: App): void {
    app.saveLocalStorage?.('backlink-metadata-updater:watch-reset', Date.now());
    quarantined.delete(app);
}

export function retireWatchTarget(app: App, path: string, moved?: TFile): void {
    if (moved && isWatchQuarantined(app, path)) quarantine(app, moved.path);
    try {
        if (!app.loadLocalStorage?.(watchKey(path))) return;
        app.saveLocalStorage(watchKey(path), null);
        if (moved) app.saveLocalStorage(watchKey(moved.path), { version: 1, retired: true, created: moved.stat.ctime });
    } catch {
        quarantine(app, path);
        if (moved) quarantine(app, moved.path);
    }
}

export function saveWatchRecord(app: App, file: TFile, record: Ledger | { version: 1; retired: boolean; created: number }): void {
    try {
        app.saveLocalStorage(watchKey(file.path), record);
    } catch (error) {
        quarantine(app, file.path);
        // Deleting stale proof can still succeed when storage is full.
        app.saveLocalStorage(watchKey(file.path), null);
        throw error;
    }
}

export function watchRecord(app: App, file: TFile): Ledger | null | undefined {
    if (isWatchQuarantined(app, file.path) || !app.loadLocalStorage || !app.saveLocalStorage) return undefined;
    let record;
    try {
        record = app.loadLocalStorage(watchKey(file.path));
        if (record === null || record?.retired === true) return null;
        if (record?.reset !== app.loadLocalStorage('backlink-metadata-updater:watch-reset')) return null;
    } catch {
        quarantine(app, file.path);
        return undefined;
    }
    if (record?.created !== file.stat.ctime) return null;
    if (record?.version !== 1 || typeof record.rule !== 'string'
        || record.baseline !== baselineSnapshot(record.latest, record.history)
        || !Array.isArray(record.sources) || !record.sources.length
        || !record.sources.every((pair: unknown) => Array.isArray(pair) && pair.length === 2
            && typeof pair[0] === 'string' && pair[0].endsWith('.md') && validWatchDate(pair[1]))) return undefined;
    return record;
}

function baselineSnapshot(latest: unknown, history: unknown): string {
    return JSON.stringify({ latest, history });
}

function projectWatchDates(record: Ledger) {
    const dates = new Set(record.sources.map(([, date]) => date));
    const original = new Set(record.history || []);
    const history = dates.size ? [...(record.history ?? []), ...[...dates].sort().filter(date => !original.has(date))] : record.history;
    const latest = [...dates].reduce<string | null | undefined>((max, date) => !max || date > max ? date : max, record.latest);
    return { latest, history };
}

export function matchesWatchValues(record: Ledger, fm: { lastWatched?: unknown; watchHistory?: unknown }): boolean {
    if (record.history != null && record.history !== '' && !Array.isArray(record.history)) return false;
    const before = projectWatchDates(record);
    return fm.lastWatched === before.latest && JSON.stringify(fm.watchHistory) === JSON.stringify(before.history);
}

export function checkWatchOwnership(app: App, target: TFile, fm: { lastWatched?: unknown; watchHistory?: unknown }, record = watchRecord(app, target)): boolean {
    if (!record) return record === null;
    if (record.conflicted || (record.latest != null && record.latest !== '' && !validWatchDate(record.latest))
        || (record.history != null && record.history !== '' && (!Array.isArray(record.history) || !record.history.every(validWatchDate)))) return false;
    if (matchesWatchValues(record, fm)) return true;
    saveWatchRecord(app, target, { ...record, conflicted: true });
    new Notice('Watch dates changed outside reconciliation. Updates paused for ' + target.path);
    return false;
}

// Only an active write or the current committed value can explain a change.
// Replaying older matching values is indistinguishable from a manual edit.
const writing = new WeakMap<TFile, Ledger>();

export function hasPendingWatchEvent(file: TFile): boolean {
    return writing.has(file);
}

export function observeActiveWrite(file: TFile, fm: { lastWatched?: unknown; watchHistory?: unknown }): boolean {
    const active = writing.get(file);
    if (!active) return false;
    if (!matchesWatchValues(active, fm)) active.conflicted = true;
    return true;
}

export function hasWatchTag(value: unknown, expected: string): boolean {
    const tags = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[ ,]+/) : [];
    return tags.some(tag => typeof tag === 'string' && tag.replace(/^#/, '') === expected.replace(/^#/, ''));
}

// Save proof only after a successful target write. A mismatched record freezes future changes.
export async function writeWatchDates(app: App, target: TFile, rule: Rule, collect: () => [string, string][] | undefined): Promise<boolean> {
    const path = target.path;
    let pending: Ledger | null | undefined;
    let complete = true;
    await app.fileManager.processFrontMatter(target, fm => {
        if (target.path !== path || app.vault.getAbstractFileByPath(path) !== target) { complete = false; return; }
        const previous = watchRecord(app, target);
        if (rule.targetTag && !hasWatchTag(fm.tags, rule.targetTag)) {
            complete = previous === null;
            if (complete) new Notice('Watch dates skipped for ' + path + '. Put the required tag in the tags property.');
            return;
        }
        const identity = JSON.stringify([rule.id, rule.sourcePattern, rule.targetFolder, rule.targetTag]);
        if (previous === undefined || (previous && previous.rule !== identity)) {
            new Notice('Watch dates paused for ' + path + '. The rule or ownership record changed.');
            return;
        }
        const record: Ledger = previous ?? { version: 1, rule: identity, created: target.stat.ctime,
            reset: app.loadLocalStorage('backlink-metadata-updater:watch-reset'),
            baseline: baselineSnapshot(fm.lastWatched, fm.watchHistory),
            latest: fm.lastWatched, history: fm.watchHistory, sources: [] };
        if (!checkWatchOwnership(app, target, fm, record)) {
            if (!previous) new Notice('Watch dates left unchanged for ' + path + '. Check date and history formats.');
            return;
        }
        const sources = collect();
        if (!sources) { complete = false; return; }
        if (!previous && !sources.length) return;
        sources.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        const next = { ...record, sources };
        if (previous && JSON.stringify(previous.sources) === JSON.stringify(sources)) return;
        writing.set(target, next);
        const { latest, history } = projectWatchDates(next);
        if (latest === undefined) delete fm.lastWatched;
        else fm.lastWatched = latest;
        if (history === undefined) delete fm.watchHistory;
        else fm.watchHistory = history;
        pending = sources.length ? next : null;
    }).catch(error => {
        if (writing.get(target)?.conflicted) {
            quarantine(app, path);
            retireWatchTarget(app, path);
        }
        throw error;
    }).finally(() => writing.delete(target));
    if (target.path !== path || app.vault.getAbstractFileByPath(path) !== target) return false;
    if (pending?.conflicted) new Notice('Watch date ownership is ambiguous. Updates paused for ' + path);
    if (pending !== undefined) saveWatchRecord(app, target, pending ?? { version: 1, retired: true, created: target.stat.ctime });
    return complete;
}
