import { AstUtils, URI, UriUtils } from 'langium';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { XsmpSharedServices } from '../../xsmp-module.js';
import * as ast from '../../generated/ast-partial.js';
import { getStandardBuiltinExportName, isBuiltinLibrary } from '../../builtins.js';
import { VisibilityCache } from '../../workspace/visibility-cache.js';
import { importAssembly } from './assembly.js';
import { importCatalogue } from './catalogue.js';
import { importConfiguration } from './configuration.js';
import { importLinkBase } from './linkbase.js';
import { SmpExternalReferenceResolver, type SmpCatalogueReferences, type SmpDocumentIndex, type SmpReference } from './reference-resolver.js';
import { importSchedule } from './schedule.js';
import {
    collectSmpSearchRoots,
    type SmpWorkspaceIndex,
} from '../workspace-index.js';
import {
    detectSmpImportKind,
    fileExists,
    getDefaultImportedXsmpPath,
    parseSmpXmlFile,
    type SmpImportKind,
    type SmpImportRequest,
    type SmpRenderImportResult,
    type SmpImportResult,
    type SmpXmlObject,
} from './shared.js';

type SmpDocumentImporter = (
    root: SmpXmlObject,
    warnings: string[],
    referenceResolver: SmpExternalReferenceResolver,
) => string;

const smpDocumentImporters: Record<SmpImportKind, SmpDocumentImporter> = {
    catalogue: (root, warnings, referenceResolver) => importCatalogue(root as never, warnings, referenceResolver),
    configuration: (root, warnings, referenceResolver) => importConfiguration(root as never, warnings, referenceResolver),
    linkbase: (root, warnings) => importLinkBase(root as never, warnings),
    assembly: (root, warnings, referenceResolver) => importAssembly(root as never, warnings, referenceResolver),
    schedule: (root, warnings, referenceResolver) => importSchedule(root as never, warnings, referenceResolver),
};

export class SmpImportService {
    protected readonly services: XsmpSharedServices;
    protected readonly catalogueReferences = new WeakMap<ast.Catalogue, SmpCatalogueReferences>();
    protected readonly loadedCatalogues = new VisibilityCache<ReadonlyMap<string, SmpDocumentIndex | undefined>>();

    constructor(services: XsmpSharedServices) {
        this.services = services;
    }

    getDefaultOutputPath(inputPath: string): string {
        return getDefaultImportedXsmpPath(inputPath);
    }

    async importFile(request: SmpImportRequest): Promise<SmpImportResult> {
        await this.services.ContributionRegistry.ready;
        await this.awaitWorkspaceReady();

        const inputPath = path.resolve(request.inputPath);
        const outputPath = path.resolve(request.outputPath ?? this.getDefaultOutputPath(inputPath));

        if (!request.overwrite && await fileExists(outputPath)) {
            throw new Error(`Refusing to overwrite existing file '${outputPath}'.`);
        }

        const workspaceIndex = this.services.SmpWorkspaceIndex.createSnapshot();
        const rendered = await this.renderImportedDocument({
            inputPath,
            outputUri: URI.file(outputPath),
            workspaceIndex,
        });

        await this.ensureOutputDirectory(outputPath);
        await fs.writeFile(outputPath, rendered.content, 'utf-8');

        return {
            kind: rendered.kind,
            outputPath,
            warnings: rendered.warnings,
        };
    }

    async renderImportedDocument(request: {
        readonly inputPath: string;
        readonly outputUri: URI;
        readonly workspaceIndex?: SmpWorkspaceIndex;
    }): Promise<SmpRenderImportResult> {
        await this.services.ContributionRegistry.ready;
        await this.awaitWorkspaceReady(request.workspaceIndex);

        const inputPath = path.resolve(request.inputPath);
        const workspaceIndex = request.workspaceIndex ?? this.services.SmpWorkspaceIndex;
        const parsedDocument = await parseSmpXmlFile(inputPath);
        const kind = detectSmpImportKind(parsedDocument);
        if (!kind) {
            throw new Error(`Unsupported SMP XML root '${parsedDocument.rootKey}'. Supported imports are Catalogue, Configuration, Link Base, Assembly, and Schedule.`);
        }

        await workspaceIndex.ensureSearchRoots(
            collectSmpSearchRoots(
                this.services.workspace.WorkspaceManager.workspaceFolders,
                [path.dirname(inputPath)],
            ),
        );

        const warnings: string[] = [];
        const referenceResolver = new SmpExternalReferenceResolver(inputPath, workspaceIndex,
            this.getLoadedCatalogues(request.outputUri));
        const content = this.importParsedDocument(kind, parsedDocument.root, warnings, referenceResolver);
        await this.ensureImportedDocumentParses(content, request.outputUri);

        return {
            kind,
            content,
            warnings,
        };
    }

    protected getLoadedCatalogues(contextUri: URI): ReadonlyMap<string, SmpDocumentIndex | undefined> {
        const visibleUris = this.services.workspace.ProjectManager.getVisibleUrisForUri(contextUri);
        return this.loadedCatalogues.get(visibleUris, () => {
            const result = new Map<string, SmpDocumentIndex | undefined>();
            for (const uri of visibleUris) {
                const documentUri = URI.parse(uri);
                if (!isBuiltinLibrary(documentUri)) continue;
                const catalogue = this.services.workspace.LangiumDocuments.getDocument(documentUri)?.parseResult.value;
                if (ast.isCatalogue(catalogue)) {
                    const name = getStandardBuiltinExportName(documentUri)
                        ?? UriUtils.basename(documentUri).replace(/\.xsmpcat$/i, '.smpcat');
                    // A basename shared by contributions does not identify a unique catalogue.
                    result.set(name, result.has(name) ? undefined : {
                        kind: 'catalogue', documentName: catalogue.name, references: this.getCatalogueReferences(catalogue),
                    });
                }
            }
            return result;
        });
    }

    protected getCatalogueReferences(catalogue: ast.Catalogue): SmpCatalogueReferences {
        const cached = this.catalogueReferences.get(catalogue);
        if (cached) return cached;

        const uri = AstUtils.getDocument(catalogue).uri.toString();
        const descriptions = this.services.workspace.IndexManager.allElements(undefined, new Set([uri])).toArray();
        const references = new Map<string, SmpReference>();
        const ids: Array<[string, SmpReference]> = [];
        for (const description of descriptions) {
            if (ast.isNamedElement(description.node)) {
                const reference = { name: description.name, node: description.node };
                references.set(reference.name, reference);
                const id = this.services.DocumentationHelper.getId(description.node);
                if (id) ids.push([id, reference]);
            }
        }
        // Explicit IDs take precedence over qualified names, regardless of declaration order.
        for (const [id, reference] of ids) references.set(id, reference);
        this.catalogueReferences.set(catalogue, references);
        return references;
    }

    protected async ensureImportedDocumentParses(content: string, outputUri: URI): Promise<void> {
        const document = this.services.workspace.LangiumDocumentFactory.fromString(content, outputUri);
        const syntaxErrors = [
            ...document.parseResult.lexerErrors.map(error => ({
                message: error.message,
                line: error.line,
                column: error.column,
            })),
            ...(document.parseResult.lexerReport?.diagnostics ?? []).map(error => ({
                message: error.message,
                line: error.line,
                column: error.column,
            })),
            ...document.parseResult.parserErrors.map(error => ({
                message: error.message,
                line: error.token.startLine,
                column: error.token.startColumn,
            })),
        ];

        if (syntaxErrors.length === 0) {
            return;
        }

        const details = syntaxErrors
            .map(error => {
                const location = error.line !== undefined && error.column !== undefined
                    ? ` (${error.line}:${error.column})`
                    : '';
                return `${error.message}${location}`;
            })
            .join('\n');
        throw new Error(`Imported XSMP source contains syntax errors:\n${details}`);
    }

    protected async ensureOutputDirectory(outputPath: string): Promise<void> {
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
    }

    protected async awaitWorkspaceReady(workspaceIndex?: SmpWorkspaceIndex): Promise<void> {
        if (workspaceIndex) {
            return;
        }
        await this.services.workspace.WorkspaceManager.ready;
    }

    protected importParsedDocument(
        kind: NonNullable<ReturnType<typeof detectSmpImportKind>>,
        root: SmpXmlObject,
        warnings: string[],
        referenceResolver: SmpExternalReferenceResolver,
    ): string {
        return smpDocumentImporters[kind](root, warnings, referenceResolver);
    }
}

export { getDefaultImportedXsmpPath } from './shared.js';
