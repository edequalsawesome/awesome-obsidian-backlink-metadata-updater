import { App, TFile, Notice, moment, getLinkpath, getFrontMatterInfo, parseYaml } from 'obsidian';
import { Rule, ProcessingContext, ValueType, PluginOptions } from '../types';
import { DateExtractor } from '../utils/date-extractor';
import { hasWatchTag, isWatchQuarantined, checkWatchOwnership, matchesWatchValues, observeActiveWrite, hasPendingWatchEvent, retireWatchTarget, tracksWatchDates, validWatchDate, watchKey, watchRecord, writeWatchDates } from './watch-dates';
import { RuleEngine } from '../engine/rule-engine';

const MAX_HISTORY_ENTRIES = 100;

export class BacklinkProcessor {
    private app: App;
    private dateExtractor: DateExtractor;
    private ruleEngine: RuleEngine;
    private processingQueue: Map<string, ReturnType<typeof setTimeout>> = new Map();
    private stopped = false;
    private sourceOperations = new Map<string, Promise<unknown>>();

    constructor(app: App, dateExtractor: DateExtractor, ruleEngine: RuleEngine) {
        this.app = app;
        this.dateExtractor = dateExtractor;
        this.ruleEngine = ruleEngine;
    }

    /**
     * Process a file with debouncing to handle rapid edits.
     * Captures file path (not TFile reference) to avoid stale references.
     */
    scheduleProcessing(file: TFile, rules: Rule[], options: PluginOptions, onError?: (error: unknown) => void): void {
        if (this.stopped || file.extension !== 'md') return;
        const filePath = file.path;

        // Clear existing timeout for this file
        if (this.processingQueue.has(filePath)) {
            clearTimeout(this.processingQueue.get(filePath)!);
        }

        // Schedule new processing — re-resolve file by path at execution time
        const timeout = setTimeout(async () => {
            if (this.processingQueue.get(filePath) !== timeout) return;
            this.processingQueue.delete(filePath);
            const currentFile = this.app.vault.getAbstractFileByPath(filePath);
            if (currentFile instanceof TFile) {
                try {
                    await this.processFile(currentFile, rules, options);
                } catch (error) {
                    console.error(`Error processing file ${filePath}:`, error);
                    onError?.(error);
                }
            }
        }, options.debounceMs);

        this.processingQueue.set(filePath, timeout);
    }

    /**
     * Process a file immediately (for bulk operations)
     */
    async processFile(file: TFile, rules: Rule[], options: PluginOptions, refreshed?: Set<TFile>): Promise<void> {
        const sourcePath = file.path;
        return this.runForSource(sourcePath, () => this.processFileNow(file, rules, options, sourcePath, refreshed));
    }

    private runForSource<T>(path: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.sourceOperations.get(path) || Promise.resolve();
        const next = previous.catch(() => {}).then(operation);
        this.sourceOperations.set(path, next);
        const clear = () => {
            if (this.sourceOperations.get(path) === next) this.sourceOperations.delete(path);
        };
        void next.then(clear, clear);
        return next;
    }

    private async processFileNow(file: TFile, rules: Rule[], options: PluginOptions, sourcePath: string, refreshed?: Set<TFile>): Promise<void> {
        if (this.stopped || file.extension !== 'md') return;
        if (file.path !== sourcePath || this.app.vault.getAbstractFileByPath(sourcePath) !== file) return;
        try {
            if (options.enableLogging) {
                console.log(`BacklinkProcessor: Processing file: ${file.path}`);
            }

            // Extract outgoing links from the file
            const outgoingLinks = this.extractOutgoingLinks(file, rules);

            if (options.enableLogging) {
                console.log(`BacklinkProcessor: Found ${outgoingLinks.length} outgoing links`);
            }

            if (outgoingLinks.length === 0) {
                return; // No links to process
            }

            const watchErrors: unknown[] = [];
            for (const linkPath of outgoingLinks) {
                if (this.stopped) return;
                if (file.path !== sourcePath || this.app.vault.getAbstractFileByPath(sourcePath) !== file) return;
                const targetFile = this.app.vault.getAbstractFileByPath(linkPath);

                if (!(targetFile instanceof TFile) || targetFile.extension !== 'md') {
                    continue; // Skip if not a valid file
                }

                await this.processFileLink(file, targetFile, rules, options, watchErrors, refreshed);
            }
            if (watchErrors.length) throw watchErrors[0];
        } catch (error) {
            console.error(`Error processing file ${file.path}:`, error);
            throw error;
        }
    }

    /**
     * Process a single link between source and target file
     */
    private async processFileLink(
        sourceFile: TFile,
        targetFile: TFile,
        rules: Rule[],
        options: PluginOptions,
        watchErrors: unknown[],
        refreshed?: Set<TFile>
    ): Promise<void> {
        const targetPath = targetFile.path;
        // Find applicable rules for this file combination
        const applicableRules = this.ruleEngine.findApplicableRules(sourceFile, targetFile, rules);

        if (options.enableLogging) {
            console.log(`BacklinkProcessor: Found ${applicableRules.length} applicable rules for ${sourceFile.path} -> ${targetFile.path}`);
        }

        const unmatched = rules.find(rule => tracksWatchDates(rule, rules, options) && rule.targetTag && !applicableRules.includes(rule)
            && this.ruleEngine.allowsFolder(rule, targetFile) && this.ruleEngine.matchesSourcePattern(rule, sourceFile));
        if (unmatched?.targetTag && targetFile.extension === 'md') {
            const path = targetFile.path;
            if ((this.watchIndex.get(sourceFile.path)?.has(path) || await this.tagIndexPending(targetFile, unmatched.targetTag))
                && !this.stopped && targetFile.path === path && this.app.vault.getAbstractFileByPath(path) === targetFile) {
                this.deferWatch(targetFile, sourceFile);
            }
        }
        if (applicableRules.length === 0) {
            return; // No rules apply
        }

        // Process each applicable rule
        const sourcePath = sourceFile.path;
        for (const rule of applicableRules) {
            if (targetFile.path !== targetPath || !rules.includes(rule) || !this.ruleEngine.allowsFolder(rule, targetFile)) continue;
            if (this.stopped) return;
            if (sourceFile.path !== sourcePath || this.app.vault.getAbstractFileByPath(sourcePath) !== sourceFile) return;
            if (options.enableLogging) {
                console.log(`BacklinkProcessor: Applying rule ${rule.name} to ${targetFile.path}`);
            }
            if (typeof this.app.loadLocalStorage === 'function' && typeof this.app.saveLocalStorage === 'function' && tracksWatchDates(rule, rules, options)) {
                if (refreshed?.has(targetFile)) {
                    this.deferredWatch.get(targetFile)?.add(sourceFile);
                    continue;
                }
                refreshed?.add(targetFile);
                const path = targetFile.path;
                const stillCurrent = () => !this.stopped && targetFile.path === path && this.app.vault.getAbstractFileByPath(path) === targetFile;
                const completed = await this.refreshWatchDates(targetFile, rule, rules, options).catch(error => {
                    if (stillCurrent()) this.deferWatch(targetFile, sourceFile);
                    watchErrors.push(error);
                    return false;
                });
                if (!completed) {
                    if (stillCurrent()) this.deferWatch(targetFile, sourceFile);
                    continue;
                }
                this.deferredWatch.delete(targetFile);
                continue;
            }
            await this.applyRule(sourceFile, targetFile, rule, options, rules);
        }
    }

    /**
     * Apply a specific rule to update target file metadata
     */
    private async applyRule(
        sourceFile: TFile,
        targetFile: TFile,
        rule: Rule,
        options: PluginOptions,
        rules: Rule[]
    ): Promise<void> {
        try {
            const generatedFields = rules.map(item => item.updateField);
            // Create processing context
            const context: ProcessingContext = {
                sourceFile: sourceFile.path,
                targetFile: targetFile.path,
                extractedDate: rule.valueType === 'date' || rule.valueType === 'date_and_title'
                    ? this.dateExtractor.extractDate(sourceFile, generatedFields) || undefined : undefined,
                extractedTitle: rule.valueType === 'date_and_title'
                    ? this.dateExtractor.extractTitle(sourceFile, generatedFields) || undefined : undefined,
                rule
            };

            // Generate the value to update
            const updateValue = this.generateUpdateValue(context, options);
            if (updateValue === null || updateValue === undefined) {
                if (options.enableLogging) {
                    console.log(`BacklinkProcessor: No valid value generated for rule ${rule.name} (${rule.valueType}), skipping update`);
                }
                return; // No valid value to update
            }

            // Apply the update to the target file
            await this.updateTargetFileMetadata(targetFile, rule.updateField, updateValue, context, options, rules);

        } catch (error) {
            console.error(`Error applying rule ${rule.id}:`, error);
            throw error;
        }
    }

    /**
     * Generate the value to update based on the rule's value type
     */
    private generateUpdateValue(context: ProcessingContext, options: PluginOptions): any {
        switch (context.rule.valueType) {
            case 'date':
                return context.extractedDate;

            case 'date_and_title':
                if (context.extractedDate && context.extractedTitle) {
                    return {
                        date: context.extractedDate,
                        title: context.extractedTitle,
                        source: `[[${context.sourceFile}]]`
                    };
                }
                return context.extractedDate;

            case 'append_link':
                return `[[${context.sourceFile}]]`;

            case 'append_unique_link':
                return `[[${context.sourceFile}]]`;

            case 'replace_link':
                return `[[${context.sourceFile}]]`;

            default:
                return null;
        }
    }

    private canWrite(file: TFile, path: string, rule: Rule, rules: Rule[]): boolean {
        return !this.stopped && file.path === path && this.app.vault.getAbstractFileByPath(path) === file
            && rules.includes(rule) && rule.enabled && this.ruleEngine.allowsFolder(rule, file);
    }

    private async updateTargetFileMetadata(
        targetFile: TFile,
        field: string,
        value: any,
        context: ProcessingContext,
        options: PluginOptions,
        rules: Rule[]
    ): Promise<void> {
        if (this.stopped) return;
        if (['__proto__', 'constructor', 'prototype'].includes(field)) {
            throw new Error('Reserved metadata field name');
        }
        await this.app.fileManager.processFrontMatter(targetFile, (frontMatter: any) => {
            if (!this.canWrite(targetFile, context.targetFile, context.rule, rules)) return;
            const currentValue = Object.prototype.hasOwnProperty.call(frontMatter, field) ? frontMatter[field] : undefined;
            const newValue = this.mergeValues(currentValue, value, context.rule.valueType, options);

            if (options.enableLogging) {
                console.log(`BacklinkProcessor: Processing field ${field}, currentValue:`, currentValue, 'newValue:', newValue);
            }

            // Add history tracking if enabled (before updating the field)
            const shouldPreserveHistory = context.rule.preserveHistory !== undefined
                ? context.rule.preserveHistory
                : options.preserveHistory;

            if (shouldPreserveHistory && value !== null && value !== undefined) {
                this.addToHistory(frontMatter, field, value, context);
            }

            if (newValue !== undefined) {
                frontMatter[field] = newValue;
            }
        });
    }

    /**
     * Merge new value with existing value based on value type
     */
    private mergeValues(currentValue: any, newValue: any, valueType: ValueType, options: PluginOptions): any {
        switch (valueType) {
            case 'date': {
                // Extract date strings for comparison
                const currentDateStr = typeof currentValue === 'string' ? currentValue : null;
                const newDateStr = typeof newValue === 'string' ? newValue : null;

                if (currentDateStr && newDateStr) {
                    const currentDate = this.parseStoredDate(currentDateStr, options.dateFormat);
                    const newDate = moment(newDateStr, options.dateFormat, true);
                    const currentValid = currentDate.isValid();
                    const newValid = newDate.isValid();

                    if (!currentValid) return currentValue;
                    if (!newValid || newDate > currentDate) {
                        return newValid ? newDateStr : currentDateStr;
                    }
                    return currentDateStr;
                }
                if (newDateStr) {
                    if (moment(newDateStr, options.dateFormat, true).isValid()) return newDateStr;
                }
                return currentValue;
            }

            case 'date_and_title': {
                // Extract date from objects or strings for comparison
                const currentDateVal = typeof currentValue === 'object' && currentValue?.date
                    ? currentValue.date
                    : (typeof currentValue === 'string' ? currentValue : null);
                const newDateVal = typeof newValue === 'object' && newValue?.date
                    ? newValue.date
                    : (typeof newValue === 'string' ? newValue : null);

                if (currentDateVal && newDateVal) {
                    const currentDate = this.parseStoredDate(currentDateVal, options.dateFormat);
                    const newDate = moment(newDateVal, options.dateFormat, true);
                    const currentValid = currentDate.isValid();
                    const newValid = newDate.isValid();

                    if (!currentValid) return currentValue;
                    if (newValid && newDate.valueOf() === currentDate.valueOf()
                        && currentValue?.source && currentValue.source === newValue?.source) return newValue;
                    if (!newValid || newDate > currentDate) {
                        return newValid ? newValue : currentValue;
                    }
                    return currentValue;
                }
                if (newDateVal) {
                    if (moment(newDateVal, options.dateFormat, true).isValid()) return newValue;
                }
                return currentValue;
            }

            case 'append_link':
                if (currentValue === undefined) {
                    return [newValue];
                } else if (Array.isArray(currentValue)) {
                    return [...currentValue, newValue];
                } else {
                    return [currentValue, newValue];
                }

            case 'append_unique_link':
                if (currentValue === undefined) {
                    return [newValue];
                } else if (Array.isArray(currentValue)) {
                    return currentValue.includes(newValue) ? currentValue : [...currentValue, newValue];
                } else {
                    return currentValue === newValue ? [currentValue] : [currentValue, newValue];
                }

            case 'replace_link':
                return newValue;

            default:
                return newValue;
        }
    }

    private parseStoredDate(value: string, format: string): moment.Moment {
        const configured = moment(value, format, true);
        return configured.isValid() ? configured : moment(value, moment.ISO_8601, true);
    }

    /**
     * Add entry to history tracking (capped at MAX_HISTORY_ENTRIES)
     */
    private addToHistory(frontMatter: any, field: string, value: any, context: ProcessingContext): void {
        // Use custom history field names for specific fields
        const historyField = this.getHistoryField(field);
        const oversized = historyField === 'watchHistory' && Array.isArray(frontMatter[historyField])
            && frontMatter[historyField].length > MAX_HISTORY_ENTRIES
            && (isWatchQuarantined(this.app, context.targetFile) || !!this.app.loadLocalStorage?.('backlink-metadata-updater:watch-reset'));

        if (!Array.isArray(frontMatter[historyField])) {
            const existing = Object.prototype.hasOwnProperty.call(frontMatter, historyField) ? frontMatter[historyField] : undefined;
            frontMatter[historyField] = existing == null ? [] : [existing];
        }

        // For date fields, just store the date value (YYYY-MM-DD)
        let historyEntry: any;
        if (field === 'lastWatched' || field === 'lastRead') {
            historyEntry = value;
        } else {
            historyEntry = {
                field,
                value,
                timestamp: new Date().toISOString(),
                sourceContext: context.sourceFile
            };
        }

        // Avoid duplicates for date fields
        if (field === 'lastWatched' || field === 'lastRead') {
            if (!frontMatter[historyField].includes(value)) {
                frontMatter[historyField].push(historyEntry);
            }
        } else {
            const duplicate = frontMatter[historyField].some((entry: any) =>
                entry?.sourceContext === context.sourceFile && JSON.stringify(entry.value) === JSON.stringify(value));
            if (!duplicate) frontMatter[historyField].push(historyEntry);
        }

        // Cap history array size
        if (!oversized && frontMatter[historyField].length > MAX_HISTORY_ENTRIES) {
            if (historyField === 'watchHistory') {
                const file = this.app.vault.getAbstractFileByPath(context.targetFile);
                const saved = this.app.loadLocalStorage?.(watchKey(context.targetFile));
                if (file instanceof TFile && saved?.version === 1 && saved.created === file.stat.ctime) return;
            }
            frontMatter[historyField] = frontMatter[historyField].slice(-MAX_HISTORY_ENTRIES);
        }
    }

    /**
     * Extract outgoing links from a file (body content + frontmatter)
     */
    private getHistoryField(field: string): string {
        return field === 'lastWatched' ? 'watchHistory' : field === 'lastRead' ? 'readHistory' : `${field}History`;
    }

    extractOutgoingLinks(file: TFile, rules: Rule[] = []): string[] {
        const cache = this.app.metadataCache.getFileCache(file);
        const links: string[] = [];
        const generatedFields = new Set<string>();
        for (const rule of rules) {
            generatedFields.add(rule.updateField);
            generatedFields.add(this.getHistoryField(rule.updateField));
        }

        // Extract links from body content
        if (cache?.links) {
            for (const link of cache.links) {
                const resolvedFile = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link), file.path);
                if (resolvedFile && resolvedFile instanceof TFile) {
                    links.push(resolvedFile.path);
                }
            }
        }

        // Extract links from frontmatter
        if (cache?.frontmatter) {
            // Check frontmatterLinks if available (Obsidian 1.4+)
            if (cache.frontmatterLinks) {
                for (const link of cache.frontmatterLinks) {
                    if (generatedFields.has(link.key.split('.')[0])) continue;
                    const resolvedFile = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link), file.path);
                    if (resolvedFile && resolvedFile instanceof TFile) {
                        links.push(resolvedFile.path);
                    }
                }
            } else {
                // Fallback: manually parse common frontmatter fields that might contain links
                const frontmatter = cache.frontmatter;

                // Check common fields that might contain links
                const fieldsToCheck = ['attendees', 'attendee', 'participants', 'participant',
                                       'people', 'person', 'with', 'employee', 'employees',
                                       'team', 'members', 'related', 'links', 'notes'];

                for (const field of fieldsToCheck) {
                    if (generatedFields.has(field)) continue;
                    const value = frontmatter[field];
                    if (value) {
                        const values = Array.isArray(value) ? value : [value];

                        for (const val of values) {
                            if (typeof val === 'string') {
                                // Declare regex inside loop to avoid lastIndex state leak
                                const linkPattern = /\[\[([^\]]+)\]\]/g;
                                let match;
                                while ((match = linkPattern.exec(val)) !== null) {
                                    const linkPath = getLinkpath(match[1].split('|')[0]);
                                    const resolvedFile = this.app.metadataCache.getFirstLinkpathDest(linkPath, file.path);
                                    if (resolvedFile && resolvedFile instanceof TFile) {
                                        links.push(resolvedFile.path);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        return [...new Set(links)]; // Remove duplicates
    }

    /**
     * Get all files that link to a target file
     */
    getIncomingLinks(targetFile: TFile): TFile[] {
        const resolvedLinks = this.app.metadataCache.resolvedLinks;
        const incomingFiles: TFile[] = [];

        for (const sourcePath in resolvedLinks) {
            const sourceFile = this.app.vault.getAbstractFileByPath(sourcePath);
            if (!(sourceFile instanceof TFile)) continue;

            const links = resolvedLinks[sourcePath];
            if (links[targetFile.path]) {
                incomingFiles.push(sourceFile);
            }
        }

        return incomingFiles;
    }

    /**
     * Process all files in the vault (for bulk operations).
     * Yields to UI every batch to prevent freezing.
     */
    async processAllFiles(rules: Rule[], options: PluginOptions, onProgress?: (current: number, total: number) => void): Promise<void> {
        const allFiles = this.app.vault.getMarkdownFiles();
        let processed = 0;
        const BATCH_SIZE = 20;

        const refreshed = new Set<TFile>();
        for (const file of allFiles) {
            if (this.stopped) return;
            await this.processFile(file, rules, options, refreshed);
            processed++;

            if (onProgress) {
                onProgress(processed, allFiles.length);
            }

            // Yield to UI every batch so it can repaint
            if (processed % BATCH_SIZE === 0) {
                await new Promise(resolve => setTimeout(resolve, 0));
            }
        }
    }

    /**
     * Clean up metadata when links are removed
     */
    async cleanupRemovedLinks(sourceFile: TFile, removedLinks: string[], rules: Rule[], options: PluginOptions, sourcePath = sourceFile.path, watchOnly = false): Promise<boolean> {
        if (!options.updateOnDelete) return false;
        if (removedLinks.length === 0) return true;
        return this.runForSource(sourcePath, () => this.cleanupRemovedLinksNow(sourceFile, removedLinks, rules, options, sourcePath, watchOnly));
    }

    private async cleanupRemovedLinksNow(sourceFile: TFile, removedLinks: string[], rules: Rule[], options: PluginOptions, sourcePath: string, watchOnly: boolean): Promise<boolean> {
        if (!options.updateOnDelete) return false;

        for (const linkPath of removedLinks) {
            if (this.stopped || !options.updateOnDelete) return false;
            const targetFile = this.app.vault.getAbstractFileByPath(linkPath);
            const tracked = options.reconcileWatchDates && this.watchIndex.get(sourcePath)?.has(linkPath)
                && rules.some(rule => tracksWatchDates(rule, rules, options) && this.ruleEngine.allowsFolder(rule, { path: linkPath }));
            if (!(targetFile instanceof TFile) || targetFile.extension !== 'md') {
                if (tracked) return false;
                continue;
            }
            if (tracked && !this.app.metadataCache.getFileCache(targetFile)) return false;

            const applicableRules = this.ruleEngine.findApplicableRules({ ...sourceFile, path: sourcePath } as TFile, targetFile, rules);

            if (tracked
                && rules.some(rule => tracksWatchDates(rule, rules, options) && rule.targetTag && this.ruleEngine.allowsFolder(rule, targetFile) && !applicableRules.includes(rule))) return false;
            for (const rule of applicableRules) {
                if (!this.canWrite(targetFile, linkPath, rule, rules)) continue;
                if (this.stopped || !options.updateOnDelete) return false;
                if (typeof this.app.loadLocalStorage === 'function' && typeof this.app.saveLocalStorage === 'function' && tracksWatchDates(rule, rules, options)) {
                    if (!await this.refreshWatchDates(targetFile, rule, rules, options, sourcePath)) return false;
                    continue;
                }
                const current = this.app.vault.getAbstractFileByPath(sourcePath);
                if (current instanceof TFile && current.extension === 'md'
                    && this.extractOutgoingLinks(current, rules).includes(linkPath)) continue;
                if (watchOnly) continue;
                await this.removeFromMetadata(targetFile, linkPath, sourcePath, rule, rules);
            }
        }
        return true;
    }

    private deferredWatch = new Map<TFile, Set<TFile>>();

    private deferWatch(target: TFile, source: TFile): void {
        const pending = this.deferredWatch.get(target) ?? new Set<TFile>();
        if (!pending.size) new Notice('Watch dates deferred for ' + target.path + '. Retry pending backlink cleanup after indexing.');
        pending.add(source);
        this.deferredWatch.set(target, pending);
    }

    get deferredCount(): number {
        return this.deferredWatch.size;
    }

    async retryWatchDates(rules: Rule[], options: PluginOptions): Promise<void> {
        const rule = rules.find(candidate => tracksWatchDates(candidate, rules, options));
        if (!rule) return;
        for (const target of [...this.deferredWatch.keys()]) {
            if (this.stopped) return;
            try {
                if (await this.refreshWatchDates(target, rule, rules, options)) this.deferredWatch.delete(target);
            } catch (error) {
                if (!this.stopped) new Notice('Watch date retry failed for ' + target.path + ': ' + String(error));
            }
        }
    }

    async observeWatchTarget(file: TFile, data?: string): Promise<void> {
        const atEvent = watchRecord(this.app, file);
        if (atEvent?.conflicted || (!atEvent && !hasPendingWatchEvent(file))) return;
        const cache = this.app.metadataCache.getFileCache(file);
        let values = cache?.frontmatter;
        if (data !== undefined || !values) {
            const info = getFrontMatterInfo(data ?? await this.app.vault.read(file));
            try {
                values = info.exists ? parseYaml(info.frontmatter) : undefined;
            } catch {
                values = undefined;
            }
        }
        const { lastWatched, watchHistory } = values ?? {};
        if (atEvent && matchesWatchValues(atEvent, { lastWatched, watchHistory })) return;
        if (observeActiveWrite(file, { lastWatched, watchHistory }) || !atEvent) return;
        checkWatchOwnership(this.app, file, { lastWatched, watchHistory }, atEvent);
    }

    private watchIndex = new Map<string, Set<string>>();

    forgetWatchTarget(path: string, moved?: TFile): void {
        retireWatchTarget(this.app, path, moved);
        for (const [source, targets] of this.watchIndex) {
            targets.delete(path);
            if (!targets.size) this.watchIndex.delete(source);
        }
        for (const file of this.deferredWatch.keys()) {
            if (file === moved || file.path === path || this.app.vault.getAbstractFileByPath(file.path) !== file) this.deferredWatch.delete(file);
        }
    }

    seedWatchTarget(file: TFile): void {
        for (const [source] of watchRecord(this.app, file)?.sources ?? []) this.rememberWatchTarget(source, file.path);
    }

    private rememberWatchTarget(source: string, target: string): void {
        const targets = this.watchIndex.get(source) ?? new Set<string>();
        targets.add(target);
        this.watchIndex.set(source, targets);
    }

    watchTargets(path: string): string[] {
        return [...(this.watchIndex.get(path) ?? [])];
    }

    private refreshWatchDates(target: TFile, rule: Rule, rules: Rule[], options: PluginOptions, removed?: string): Promise<boolean> {
        return this.runForSource('\0watch:' + target.path, () => this.refreshWatchDatesNow(target, rule, rules, options, removed));
    }

    private async tagIndexPending(target: TFile, tag: string): Promise<boolean> {
        if (!this.app.metadataCache.getFileCache(target)) return true;
        try {
            const info = getFrontMatterInfo(await this.app.vault.read(target));
            return info.exists && hasWatchTag(parseYaml(info.frontmatter)?.tags, tag);
        } catch {
            return true;
        }
    }

    private async refreshWatchDatesNow(target: TFile, rule: Rule, rules: Rule[], options: PluginOptions, removed?: string): Promise<boolean> {
        const targetPath = target.path;
        if (!this.ruleEngine.allowsFolder(rule, target)) return true;
        const prior = watchRecord(this.app, target);
        if (prior === undefined) {
            if (!this.stopped) new Notice('Watch dates paused for ' + target.path + '. Check local ownership and Obsidian version.');
            return false;
        }
        if (prior?.conflicted) return true;
        if (rule.targetTag && !prior) {
            if (!this.ruleEngine.matchesTargetCriteria(rule, target)) return !(await this.tagIndexPending(target, rule.targetTag));
        }
        if (removed && !prior?.sources.some(([path]) => path === removed)) return true;
        const tracked = new Map(prior?.sources);
        const sources: [string, string][] = [];

        let missingDate = false;
        const inputs = this.app.vault.getMarkdownFiles().filter(file => this.ruleEngine.matchesSourcePattern(rule, file));
        const snapshot = inputs.map(file => ({ file, path: file.path, modified: file.stat.mtime, cache: this.app.metadataCache.getFileCache(file) }));
        for (const { file, cache } of snapshot) {
            if (!cache || (cache.frontmatterLinks?.length && !cache.frontmatter)) return false;
            if (this.extractOutgoingLinks(file, rules).includes(target.path)) {
                const date = cache.frontmatter?.date;
                if (!validWatchDate(date)) {
                    if (tracked.has(file.path)) return false;
                    missingDate = true;
                    continue;
                }
                sources.push([file.path, date]);
            }
        }

        // A partial index can contain other valid links while omitting this target.
        const dates = new Set(sources.map(([, date]) => date));
        const retiring = new Set([...tracked.values()].filter(date => !dates.has(date)));
        const linked = new Map(sources);
        const sharedChange = [...tracked].some(([path, date]) => dates.has(date) && linked.get(path) !== date);
        const pending = this.deferredWatch.get(target);
        if (pending || removed || sharedChange || retiring.size || sources.some(([path, date]) => tracked.get(path) !== date)) {
            if (retiring.size && missingDate) return false;
            for (const { file, cache } of snapshot) {
                if (this.stopped) return false;
                if (!pending?.has(file) && !sharedChange && !retiring.size && file.path !== removed && (!linked.has(file.path) || linked.get(file.path) === tracked.get(file.path))) continue;
                if (!cache) return false;
                let text = await this.app.vault.read(file);
                const info = getFrontMatterInfo(text);
                let properties: Record<string, unknown> | undefined;
                try {
                    properties = info.exists ? parseYaml(info.frontmatter) : undefined;
                } catch {
                    return false;
                }
                const date = properties?.date;
                if (linked.has(file.path)) {
                    if (linked.get(file.path) !== date) return false;
                    const hasLink = [...(cache.links ?? []), ...(cache.frontmatterLinks ?? [])].some(link => {
                        if (!link.original || this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link), file.path) !== target) return false;
                        if ('key' in link) {
                            const key = link.key.split('.')[0];
                            if (rules.some(rule => rule.updateField === key || this.getHistoryField(rule.updateField) === key)) return false;
                            const value = properties?.[key];
                            return (Array.isArray(value) ? value : [value]).some(item => typeof item === 'string' && item.trim() === link.original);
                        }
                        const offset = link.position?.start.offset ?? text.indexOf(link.original);
                        if (offset < info.contentStart) return false;
                        if (offset < 0 || !text.startsWith(link.original, offset)) return false;
                        if (/ {4}|\t/.test(text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset))) return false;
                        const preceding = text.slice(info.contentStart, offset);
                        // Only strip simple inline spans. Mixed contexts need a fresh index.
                        if (/\\[`~%<!]|``|~~~|%%|<|\$/.test(preceding)) return false;
                        const prefix = preceding.replace(/`[^`\n]+`/g, '');
                        return !/[!\\]$/.test(prefix) && !prefix.includes('`');
                    });
                    if (!hasLink) return false;
                    continue;
                }
                if (pending?.has(file) && !tracked.has(file.path) && !retiring.size && !validWatchDate(date)) continue;
                if (!pending?.has(file) && !tracked.has(file.path) && validWatchDate(date) && !retiring.has(date)) continue;
                // YAML escape sequences can hide link delimiters from a raw text scan.
                for (const [key, value] of Object.entries(properties ?? {})) {
                    let decoded = JSON.stringify(value);
                    if (!decoded?.includes('[[') && !decoded?.includes('](')) continue;
                    if (decoded !== JSON.stringify(cache.frontmatter?.[key])) return false;
                    for (const link of cache.frontmatterLinks ?? []) {
                        if (link.original && link.key.split('.')[0] === key) decoded = decoded.replace(link.original, '');
                    }
                    if (decoded.includes('[[') || decoded.includes('](')) return false;
                }
                for (const embed of cache.embeds ?? []) {
                    if (embed.original && !text.includes('\\' + embed.original)) text = text.replace(embed.original, '');
                }
                for (const link of [...(cache.links ?? []), ...(cache.frontmatterLinks ?? [])]) {
                    const destination = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link), file.path);
                    if (destination === target) return false;
                    if (!destination && !/^(https?:|mailto:)/i.test(link.link)) {
                        const name = getLinkpath(link.link).split('/').pop()?.replace(/\.md$/i, '');
                        if (!link.original || !name || name.includes('%')
                            || name.normalize().toLowerCase() === target.basename.normalize().toLowerCase()) return false;
                    }
                    if (link.original && !link.original.slice(2).includes('[[')) text = text.replace(link.original, '');
                }
                text = text.replace(/\[[^\][\n]*\]\((?:https?:|mailto:)[^\s[\]()]+\)/gi, '');
                if (text.includes('[[') || /\](?:\(|\[)/.test(text)) return false;
            }
        }

        if (this.stopped || target.path !== targetPath) return false;
        const complete = await writeWatchDates(this.app, target, rule, () => {
            if (this.stopped || !tracksWatchDates(rule, rules, options)) return;
            const witness = sources[0]?.[0] ?? prior?.sources[0]?.[0];
            if (witness && !this.ruleEngine.findApplicableRules({ path: witness } as TFile, target, rules).includes(rule)) return;
            if (snapshot.some(({ file, path, modified, cache }) => file.path !== path || file.stat.mtime !== modified
                || this.app.vault.getAbstractFileByPath(path) !== file || this.app.metadataCache.getFileCache(file) !== cache)) return;
            if (this.app.vault.getMarkdownFiles().filter(file => this.ruleEngine.matchesSourcePattern(rule, file)).length !== inputs.length) return;
            for (const [path] of sources) this.rememberWatchTarget(path, target.path);
            return sources;
        });
        if (complete) {
            const saved = watchRecord(this.app, target);
            if (saved === undefined) return false;
            this.deferredWatch.delete(target);
            const current = new Map(saved?.sources);
            for (const path of tracked.keys()) {
                if (!current.has(path)) {
                    const targets = this.watchIndex.get(path);
                    targets?.delete(target.path);
                    if (!targets?.size) this.watchIndex.delete(path);
                }
            }
        }
        return complete;
    }

    /**
     * Remove specific values from metadata
     */
    private async removeFromMetadata(
        targetFile: TFile,
        path: string,
        sourceFilePath: string,
        rule: Rule,
        rules: Rule[]
    ): Promise<void> {
        const { updateField: field, valueType } = rule;
        await this.app.fileManager.processFrontMatter(targetFile, (frontMatter: any) => {
            if (!this.canWrite(targetFile, path, rule, rules)) return;
            const currentValue = frontMatter[field];
            if (currentValue === undefined) return;

            const linkToRemove = `[[${sourceFilePath}]]`;

            if (Array.isArray(currentValue)) {
                frontMatter[field] = currentValue.filter((item: any) => {
                    if (typeof item === 'string') {
                        return item !== linkToRemove;
                    } else if (item && typeof item === 'object' && item.source) {
                        return item.source !== linkToRemove;
                    }
                    return true;
                });

                // Clean up empty arrays
                if (frontMatter[field].length === 0) {
                    delete frontMatter[field];
                }
            } else if (currentValue === linkToRemove || (valueType === 'date_and_title' && currentValue?.source === linkToRemove)) {
                delete frontMatter[field];
            }
        });
    }

    /**
     * Cancel all pending processing
     */
    cancelAllProcessing(): void {
        this.stopped = true;
        for (const timeout of this.processingQueue.values()) {
            clearTimeout(timeout);
        }
        this.processingQueue.clear();
        this.deferredWatch.clear();
        this.watchIndex.clear();
    }
}
