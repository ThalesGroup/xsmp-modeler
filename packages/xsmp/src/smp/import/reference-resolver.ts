import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as ast from '../../generated/ast-partial.js';
import {
    detectSmpImportKind,
    getAttribute,
    getChildObjects,
    parseSmpXml,
    type ParsedSmpXmlDocument,
    type SmpImportKind,
    type SmpXmlObject,
} from './shared.js';
import type { SmpWorkspaceIndex } from '../workspace-index.js';

export type SmpCatalogueReferences = ReadonlyMap<string, SmpReference>;

export interface SmpReference {
    readonly name: string;
    readonly node: SmpXmlObject | ast.NamedElement;
}

export interface SmpDocumentIndex {
    readonly kind: SmpImportKind;
    readonly documentName?: string;
    readonly references: SmpCatalogueReferences;
}

export class SmpExternalReferenceResolver {
    protected readonly inputDirectory: string;
    protected readonly workspaceIndex: SmpWorkspaceIndex;
    protected readonly ambiguousHrefWarnings = new Set<string>();
    protected readonly mismatchedKindWarnings = new Set<string>();
    protected readonly unsupportedHrefWarnings = new Set<string>();
    protected readonly unresolvedIdWarnings = new Set<string>();
    protected readonly loadedDocuments?: ReadonlyMap<string, SmpDocumentIndex | undefined>;

    constructor(inputPath: string, workspaceIndex: SmpWorkspaceIndex,
        loadedDocuments?: ReadonlyMap<string, SmpDocumentIndex | undefined>) {
        this.inputDirectory = path.dirname(path.resolve(inputPath));
        this.workspaceIndex = workspaceIndex;
        this.loadedDocuments = loadedDocuments;
    }

    resolveReferenceText(
        href: string | undefined,
        fragment: string | undefined,
        title: string | undefined,
        warnings: string[],
        fallbackLabel: string,
    ): string | undefined {
        return this.resolveReference(href, fragment, title, warnings, fallbackLabel)?.name;
    }

    resolveReference(
        href: string | undefined,
        fragment: string | undefined,
        title: string | undefined,
        warnings: string[],
        fallbackLabel: string,
    ): SmpReference | undefined {
        const index = this.resolveExternalDocumentIndex(href, warnings, fallbackLabel);
        if (!index) return undefined;
        const reference = lookupReference(index.references, fragment, title);
        if (!reference && fragment) {
            this.warnUnresolvedId(href, fragment, warnings, fallbackLabel);
        }
        return reference;
    }

    resolveDocumentName(
        fileReference: string | undefined,
        warnings: string[],
        fallbackLabel: string,
        expectedKinds?: readonly SmpImportKind[],
    ): string | undefined {
        const index = this.resolveExternalDocumentIndex(fileReference, warnings, fallbackLabel, expectedKinds);
        if (index?.documentName) {
            return index.documentName;
        }
        return undefined;
    }

    protected warnUnresolvedId(
        href: string | undefined,
        fragment: string,
        warnings: string[],
        fallbackLabel: string,
    ): void {
        const key = `${href ?? '__missing__'}#${fragment}`;
        if (this.unresolvedIdWarnings.has(key)) {
            return;
        }
        this.unresolvedIdWarnings.add(key);
        warnings.push(`Could not resolve external ${fallbackLabel} id '${fragment}' from '${href ?? '__missing__'}'; falling back to title or fragment text.`);
    }

    protected resolveExternalDocumentIndex(
        href: string | undefined,
        warnings: string[],
        fallbackLabel: string,
        expectedKinds?: readonly SmpImportKind[],
    ): SmpDocumentIndex | undefined {
        const externalPath = this.resolveExternalDocumentPath(href, warnings, fallbackLabel);
        if (externalPath === null) return undefined;
        let index: SmpDocumentIndex | undefined;
        if (externalPath) {
            const cached = this.workspaceIndex.getCachedExternalDocumentIndex(externalPath) as SmpDocumentIndex | null | undefined;
            if (cached !== undefined) {
                index = cached ?? undefined;
            } else {
                let parsedDocument: ParsedSmpXmlDocument;
                try {
                    parsedDocument = parseSmpXml(fs.readFileSync(externalPath, 'utf-8'));
                } catch {
                    this.workspaceIndex.setCachedExternalDocumentIndex(externalPath, null);
                    return undefined;
                }
                const kind = detectSmpImportKind(parsedDocument);
                if (!kind) {
                    const warningKey = `${externalPath}:${fallbackLabel}`;
                    if (!this.unsupportedHrefWarnings.has(warningKey)) {
                        this.unsupportedHrefWarnings.add(warningKey);
                        warnings.push(`External ${fallbackLabel} file '${externalPath}' is not a supported SMP import document; falling back to title or fragment text.`);
                    }
                    this.workspaceIndex.setCachedExternalDocumentIndex(externalPath, null);
                    return undefined;
                }
                index = buildExternalDocumentIndex(kind, parsedDocument.root);
                this.workspaceIndex.setCachedExternalDocumentIndex(externalPath, index);
            }
        } else {
            const name = extractExternalFilePart(href);
            index = name ? this.loadedDocuments?.get(name) : undefined;
        }
        if (index && expectedKinds && !expectedKinds.includes(index.kind)) {
            const warningKey = `${href}:${fallbackLabel}:${expectedKinds.join('|')}`;
            if (!this.mismatchedKindWarnings.has(warningKey)) {
                this.mismatchedKindWarnings.add(warningKey);
                warnings.push(`External ${fallbackLabel} file '${externalPath ?? href}' is a ${index.kind} document, expected ${expectedKinds.join(' or ')}; falling back to title or fragment text.`);
            }
            return undefined;
        }
        return index;
    }

    protected resolveExternalDocumentPath(
        href: string | undefined,
        warnings: string[],
        fallbackLabel: string,
    ): string | null | undefined {
        const filePart = extractExternalFilePart(href);
        if (!filePart) {
            return undefined;
        }

        const normalizedPart = normalizeSearchPath(filePart);
        if (!normalizedPart) {
            return undefined;
        }
        // Retain missing references too: a later file creation can resolve them.
        this.workspaceIndex.recordExternalReference(path.basename(normalizedPart));
        const directCandidates = new Set<string>();
        if (path.isAbsolute(normalizedPart)) {
            directCandidates.add(path.resolve(normalizedPart));
        } else {
            directCandidates.add(path.resolve(this.inputDirectory, normalizedPart));
        }

        for (const candidate of directCandidates) {
            if (isFile(candidate)) {
                return candidate;
            }
        }

        const basename = path.basename(normalizedPart);
        const candidates = this.workspaceIndex.findWorkspaceCandidates(basename, normalizedPart, this.inputDirectory);
        if (candidates.length === 0) {
            return undefined;
        }

        if (candidates.length > 1) {
            const warningKey = `${filePart}:${candidates.join('|')}`;
            if (!this.ambiguousHrefWarnings.has(warningKey)) {
                this.ambiguousHrefWarnings.add(warningKey);
                const candidateList = candidates.map(candidate => `'${candidate}'`).join(', ');
                warnings.push(
                    `Multiple SMP files match external ${fallbackLabel} href '${filePart}': ${candidateList}. Not selecting one.`,
                );
            }
            return null;
        }

        return candidates[0];
    }
}

/** ID and qualified-name aliases share the same reference object. */
export function lookupReference(
    references: SmpCatalogueReferences,
    fragment: string | undefined,
    title: string | undefined,
): SmpReference | undefined {
    const exact = (fragment && references.get(fragment)) || (title && references.get(title));
    if (exact) return exact;
    if (!title) return undefined;
    let match: SmpReference | undefined;
    for (const reference of references.values()) {
        if (reference.name.endsWith(`.${title}`)) {
            if (match && match !== reference) return undefined;
            match = reference;
        }
    }
    return match;
}

function buildExternalDocumentIndex(kind: SmpImportKind, root: SmpXmlObject): SmpDocumentIndex {
    const documentName = getAttribute(root, 'Name');
    if (kind === 'catalogue') {
        return { kind, documentName, references: collectCatalogueReferences(getChildObjects(root, 'Namespace')) };
    }
    const references = new Map<string, SmpReference>();
    const ids: Array<[string, SmpReference]> = [];
    if (documentName) {
        const reference = { name: documentName, node: root };
        references.set(documentName, reference);
        const id = getAttribute(root, 'Id');
        if (id) ids.push([id, reference]);
    }
    if (kind === 'schedule') {
        for (const task of getChildObjects(root, 'Task')) {
            const name = getAttribute(task, 'Name');
            if (!name) continue;
            const reference = { name: documentName ? `${documentName}.${name}` : name, node: task };
            references.set(name, reference);
            references.set(reference.name, reference);
            const id = getAttribute(task, 'Id');
            if (id) ids.push([id, reference]);
        }
    }
    for (const [id, reference] of ids) references.set(id, reference);
    return { kind, documentName, references };
}

export function collectCatalogueReferences(namespaces: readonly SmpXmlObject[]): Map<string, SmpReference> {
    const references = new Map<string, SmpReference>();
    const ids: Array<[string, SmpReference]> = [];
    const visit = (namespace: SmpXmlObject, parent: string) => {
        const name = getAttribute(namespace, 'Name');
        if (!name) return;
        const namespaceName = parent ? `${parent}.${name}` : name;
        for (const type of getChildObjects(namespace, 'Type')) {
            const typeName = getAttribute(type, 'Name');
            if (!typeName) continue;
            const reference = { name: `${namespaceName}.${typeName}`, node: type };
            references.set(reference.name, reference);
            const id = getAttribute(type, 'Id');
            if (id) ids.push([id, reference]);
        }
        for (const nested of getChildObjects(namespace, 'Namespace')) visit(nested, namespaceName);
    };
    for (const namespace of namespaces) visit(namespace, '');
    // Explicit IDs take precedence regardless of namespace or declaration order.
    for (const [id, reference] of ids) references.set(id, reference);
    return references;
}

function extractExternalFilePart(href: string | undefined): string | undefined {
    if (!href || href.startsWith('#')) {
        return undefined;
    }
    const hashIndex = href.indexOf('#');
    return hashIndex >= 0 ? href.slice(0, hashIndex) : href;
}

function normalizeSearchPath(value: string): string | undefined {
    if (/^file:/iu.test(value)) {
        try {
            return fileURLToPath(value);
        } catch {
            return undefined;
        }
    }
    if (/^[a-z][a-z\d+.-]*:/iu.test(value) && !/^[a-z]:[\\/]/iu.test(value)) {
        return undefined;
    }
    try {
        value = decodeURIComponent(value);
    } catch {
        // Preserve legacy filesystem paths containing unescaped percent signs.
    }
    return value.replaceAll('/', path.sep).replaceAll('\\', path.sep);
}

function isFile(candidate: string): boolean {
    try {
        return fs.statSync(candidate).isFile();
    } catch {
        return false;
    }
}
