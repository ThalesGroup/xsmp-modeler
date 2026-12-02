import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { AstUtils, EmptyFileSystem } from 'langium';
import { clearDocuments, parseHelper } from 'langium/test';
import { createXsmpServices } from '@xsmp/core';
import * as ast from '@xsmp/core/ast';
import { collectCatalogueReferences, parseSmpXml, SmpImportService, type SmpCatalogueReferences } from '@xsmp/core/smp';

class TestSmpImportService extends SmpImportService {
    override getCatalogueReferences(catalogue: ast.Catalogue): SmpCatalogueReferences {
        return super.getCatalogueReferences(catalogue);
    }
}

let services: ReturnType<typeof createXsmpServices>;
let parse: ReturnType<typeof parseHelper<ast.Catalogue>>;
let importer: TestSmpImportService;

beforeAll(() => {
    services = createXsmpServices(EmptyFileSystem);
    parse = parseHelper<ast.Catalogue>(services.xsmpcat);
    importer = new TestSmpImportService(services.shared);
});

afterEach(async () => {
    await clearDocuments(services.shared);
});

async function catalogue(text: string, documentUri?: string): Promise<ast.Catalogue> {
    const document = await parse(text, { documentUri });
    expect(document.parseResult.parserErrors).toEqual([]);
    await services.shared.workspace.IndexManager.updateContent(document);
    return document.parseResult.value;
}

describe('SMP catalogue references', () => {
    test('exports XML IDs and qualified names as the same catalogue-local reference', () => {
        const source = `<Namespace xmlns:Catalogue="http://www.ecss.nl/smp/2025/Smdl/Catalogue" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" Name="demo">
            <Namespace Name="services">
                <Type xsi:type="Catalogue:Interface" Id="opaque-interface-id" Name="IEvents"/>
            </Namespace>
        </Namespace>`;
        const first = collectCatalogueReferences([parseSmpXml(source).root]);
        const second = collectCatalogueReferences([parseSmpXml(source).root]);

        for (const references of [first, second]) {
            expect(references.get('opaque-interface-id')?.name).toBe('demo.services.IEvents');
            expect(references.get('opaque-interface-id')).toBe(references.get('demo.services.IEvents'));
        }
        expect(first.get('opaque-interface-id')?.node).not.toBe(second.get('opaque-interface-id')?.node);
        expect(first.get('IEvents')).toBeUndefined();
    });

    test('prefers an XML ID over a qualified name declared later', () => {
        const namespace = parseSmpXml(`<Namespace xmlns:Catalogue="http://www.ecss.nl/smp/2025/Smdl/Catalogue" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" Name="demo">
            <Type xsi:type="Catalogue:Interface" Id="demo.Target" Name="IdentifierTarget"/>
            <Type xsi:type="Catalogue:Interface" Id="target-id" Name="Target"/>
        </Namespace>`).root;
        const references = collectCatalogueReferences([namespace]);

        expect(references.get('demo.Target')?.name).toBe('demo.IdentifierTarget');
        expect(references.get('demo.Target')).toBe(references.get('demo.IdentifierTarget'));
        expect(references.get('target-id')?.name).toBe('demo.Target');
    });

    test('resolves opaque IDs and qualified names to the same element, without short-name guessing', async () => {
        const root = await catalogue(`catalogue Example
            namespace demo { namespace services {
                /** @id opaque-interface-id */
                interface IEvents {}
            } }
        `);
        const target = AstUtils.streamAllContents(root).find(ast.isInterface);
        const references = importer.getCatalogueReferences(root);
        expect(target).toBeDefined();
        expect(references.get('opaque-interface-id')?.node).toBe(target);
        expect(references.get('opaque-interface-id')).toBe(references.get('demo.services.IEvents'));
        expect(references.get('IEvents')).toBeUndefined();
    });

    test('keeps identical IDs and qualified names scoped to their catalogue', async () => {
        const declarations = 'namespace demo { /** @id shared-id */ interface IEvents {} }';
        const first = await catalogue(`catalogue First ${declarations}`);
        const second = await catalogue(`catalogue Second ${declarations}`);
        const firstTarget = first.elements[0].elements[0];
        const secondTarget = second.elements[0].elements[0];
        const firstReferences = importer.getCatalogueReferences(first);
        const secondReferences = importer.getCatalogueReferences(second);

        for (const fragment of ['shared-id', 'demo.IEvents']) {
            expect(firstReferences.get(fragment)?.node).toBe(firstTarget);
            expect(secondReferences.get(fragment)?.node).toBe(secondTarget);
        }
        expect(firstTarget).not.toBe(secondTarget);
    });

    test('prefers an explicit ID over another element with that qualified name', async () => {
        const root = await catalogue(`catalogue Example namespace demo {
            /** @id demo.Target */
            interface IdentifierTarget {}
            interface Target {}
        }`);
        const target = root.elements[0].elements[0];
        const references = importer.getCatalogueReferences(root);
        expect(references.get('demo.Target')?.node).toBe(target);
        expect(references.get('demo.Target')).toBe(references.get('demo.IdentifierTarget'));
    });

    test('does not reuse obsolete IDs after the same document is reparsed', async () => {
        const uri = 'file:///catalogue-references.xsmpcat';
        const source = (id: string) => `catalogue Example namespace demo {
            /** @id ${id} */ interface IEvents {}
        }`;
        const previous = await catalogue(source('old-id'), uri);
        const previousTarget = previous.elements[0].elements[0];
        expect(importer.getCatalogueReferences(previous).get('old-id')?.node).toBe(previousTarget);

        await clearDocuments(services.shared);
        const current = await catalogue(source('new-id'), uri);
        const currentTarget = current.elements[0].elements[0];
        const references = importer.getCatalogueReferences(current);
        expect(references.get('old-id')).toBeUndefined();
        expect(references.get('new-id')?.node).toBe(currentTarget);
        expect(references.get('new-id')).toBe(references.get('demo.IEvents'));
        expect(currentTarget).not.toBe(previousTarget);
    });
});
